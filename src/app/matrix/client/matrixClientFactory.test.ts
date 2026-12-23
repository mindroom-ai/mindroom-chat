import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  EventStatus,
  EventType,
  MatrixEvent,
  RelationType,
  MsgType,
  PendingEventOrdering,
  Room,
  RoomEvent,
  TokenRefreshError,
  type MatrixClient,
} from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FailedSendActions } from '../../messages/FailedSendActions';
import { MatrixClientProvider } from '../hooks/useMatrixClient';
import { linkRecordContent, MINDROOM_THREAD_LINK } from '../protocol/threadLinks';
import { createMatrixClient, createMatrixFetchFn } from './matrixClientFactory';
import { useHomeserverUnreachable } from './homeserverReachability';

const mocks = vi.hoisted(() => ({
  traceDeepDiagnosticFetch: vi.fn(
    (baseFetch: typeof globalThis.fetch, input: RequestInfo | URL, init?: RequestInit) =>
      baseFetch(input, init)
  ),
  getCloudflareAccessToken: vi.fn<(url: string | URL) => string | undefined>(),
}));

vi.mock('../../diagnostics/deepTrace', () => ({
  traceDeepDiagnosticFetch: mocks.traceDeepDiagnosticFetch,
}));

vi.mock('../../native/cloudflareAccess', () => ({
  getCloudflareAccessToken: mocks.getCloudflareAccessToken,
}));

describe('createMatrixFetchFn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('adds credentials for same-origin requests', async () => {
    const baseFetch = vi.fn().mockResolvedValue({ ok: true });
    const originalLocation = (globalThis as { location?: Location }).location;

    try {
      (globalThis as { location?: Location }).location = {
        origin: 'https://example.com',
      } as Location;

      const fetchFn = createMatrixFetchFn(baseFetch);
      await fetchFn('/_matrix/client', { method: 'GET' });
    } finally {
      (globalThis as { location?: Location }).location = originalLocation;
    }

    expect(baseFetch).toHaveBeenCalledWith('/_matrix/client', {
      method: 'GET',
      credentials: 'include',
    });
  });

  it('does not add credentials for cross-origin requests', async () => {
    const baseFetch = vi.fn().mockResolvedValue({ ok: true });
    const originalLocation = (globalThis as { location?: Location }).location;

    try {
      (globalThis as { location?: Location }).location = {
        origin: 'https://example.com',
      } as Location;

      const fetchFn = createMatrixFetchFn(baseFetch);
      await fetchFn('https://other.example.com/_matrix/client', { method: 'GET' });
    } finally {
      (globalThis as { location?: Location }).location = originalLocation;
    }

    expect(baseFetch).toHaveBeenCalledWith('https://other.example.com/_matrix/client', {
      method: 'GET',
    });
  });

  it('sends the Cloudflare Access token only to the server it belongs to', async () => {
    mocks.getCloudflareAccessToken.mockImplementation((url) =>
      new URL(url).origin === 'https://hs.example' ? 'access-token' : undefined
    );
    const baseFetch = vi.fn().mockResolvedValue({ ok: true });
    const fetchFn = createMatrixFetchFn(baseFetch);

    await fetchFn('https://hs.example/_matrix/client/v3/sync', {
      headers: { Authorization: 'Bearer matrix-token' },
    });
    await fetchFn('https://other.example/_matrix/client/v3/sync', { method: 'GET' });

    const headers = new Headers(baseFetch.mock.calls[0]![1].headers);
    expect(headers.get('cf-access-token')).toBe('access-token');
    expect(headers.get('authorization')).toBe('Bearer matrix-token');
    expect(baseFetch.mock.calls[1]![1]).toEqual({ method: 'GET' });
  });

  it('refuses redirects for requests carrying the Cloudflare Access token', async () => {
    // Fetch keeps custom headers across a cross-origin redirect.
    mocks.getCloudflareAccessToken.mockReturnValue('access-token');
    const baseFetch = vi.fn().mockResolvedValue({ ok: true });
    const fetchFn = createMatrixFetchFn(baseFetch);

    await fetchFn('https://hs.example/_matrix/client/v3/sync');

    expect(baseFetch.mock.calls[0]![1].redirect).toBe('error');
    mocks.getCloudflareAccessToken.mockReset();
  });

  it('keeps a captured Matrix delegate routed through dynamic tracing', async () => {
    const baseFetch = vi.fn().mockResolvedValue({ ok: true });
    const fetchFn = createMatrixFetchFn(baseFetch);

    await fetchFn('https://matrix.example/_matrix/client/v3/sync');
    await fetchFn('https://matrix.example/_matrix/client/v3/sync');
    await fetchFn('https://matrix.example/_matrix/client/v3/sync');

    expect(mocks.traceDeepDiagnosticFetch).toHaveBeenCalledTimes(3);
    expect(baseFetch).toHaveBeenCalledTimes(3);
  });
});

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

const receiveFromSync = (room: Room, txnId: string, eventId: string) =>
  room.addLiveEvents(
    [
      new MatrixEvent({
        event_id: eventId,
        room_id: room.roomId,
        sender: '@alice:example.org',
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'hello' },
        unsigned: { transaction_id: txnId },
      }),
    ],
    { addToState: false }
  );

describe('createMatrixClient message sends', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Each entry answers one send request: an event ID, an HTTP error status, or a dropped
  // connection, noticed at once, after 10 s ('slow'), after iOS suspended the app for two
  // hours ('suspended'), or when the test calls dropPending() ('pending').
  const setup = (responses: Array<string | number>) => {
    vi.useFakeTimers();
    let dropPending: () => void = () => undefined;
    const fetchFn = vi.fn(async () => {
      const response = responses.shift();
      if (response === undefined) throw new Error('Unexpected request');
      if (response === 'suspended') vi.setSystemTime(Date.now() + TWO_HOURS_MS);
      if (response === 'slow') {
        await new Promise((resolve) => {
          setTimeout(resolve, 10_000);
        });
      }
      if (response === 'pending') {
        await new Promise<void>((resolve) => {
          dropPending = resolve;
        });
      }
      if (['offline', 'suspended', 'slow', 'pending'].includes(String(response))) {
        throw new TypeError('Load failed');
      }
      if (typeof response === 'number') {
        return new Response(JSON.stringify({ errcode: 'M_FORBIDDEN', error: 'Forbidden' }), {
          status: response,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ event_id: response }), {
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const mx = createMatrixClient({
      baseUrl: 'https://matrix.example',
      userId: '@alice:example.org',
      accessToken: 'token',
      // A dropped connection makes the client check /versions; keep that out of the sends.
      fetchFn: (input, init) =>
        String(input).endsWith('/_matrix/client/versions')
          ? Promise.reject(new TypeError('Load failed'))
          : (fetchFn as unknown as typeof fetch)(input, init),
    });
    const room = new Room('!room:example.org', mx, '@alice:example.org', {
      pendingEventOrdering: PendingEventOrdering.Chronological,
    });
    mx.store.storeRoom(room);
    const send = (txnId = 'txn-1', body = 'hello') => {
      const sending = mx.sendMessage(room.roomId, { msgtype: MsgType.Text, body }, txnId);
      // Attach immediately: the send can reject while timers advance.
      const outcome = sending.catch((error: Error) => error);
      return { outcome, event: room.getEventForTxnId(txnId)! };
    };
    const requestPaths = () =>
      fetchFn.mock.calls.map((call) => new URL(String((call as unknown[])[0])).pathname);
    return { mx, room, send, fetchFn, requestPaths, dropPending: () => dropPending() };
  };

  it('fails the encrypted queue immediately and lets the user retry both messages', async () => {
    const { mx, room, send, requestPaths } = setup(['$one', '$two']);
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const encryptEvent = vi
      .fn((event: MatrixEvent) => {
        event.makeEncrypted(EventType.RoomMessageEncrypted, {}, 'curve', 'signing');
        return Promise.resolve();
      })
      .mockRejectedValueOnce(new Error('Could not encrypt'));
    const backend: Pick<CryptoBackend, 'encryptEvent'> = { encryptEvent };
    mx['cryptoBackend'] = backend as CryptoBackend;

    const one = send('txn-one', 'one');
    const two = send('txn-two', 'two');
    await vi.advanceTimersByTimeAsync(0);

    expect(one.event.status).toBe(EventStatus.NOT_SENT);
    expect(two.event.status).toBe(EventStatus.NOT_SENT);
    expect(await one.outcome).toMatchObject({ message: 'Could not encrypt' });
    expect(await two.outcome).toBeInstanceOf(Error);
    expect(encryptEvent).toHaveBeenCalledTimes(1);
    expect(requestPaths()).toEqual([]);

    let renderer: ReactTestRenderer | undefined;
    try {
      act(() => {
        renderer = create(
          React.createElement(
            MatrixClientProvider.Provider,
            { value: mx },
            ...[one, two].map(({ event }) =>
              React.createElement(FailedSendActions, { key: event.getTxnId(), room, event })
            )
          )
        );
      });
      expect(JSON.stringify(renderer!.toJSON()).match(/Not sent/g)).toHaveLength(2);
      const retries = renderer!.root.findAll(
        (node) => node.type === 'button' && node.findAllByProps({ children: 'Retry' }).length > 0
      );
      expect(retries).toHaveLength(2);
      await act(async () => {
        for (const retry of retries) (retry.props as { onClick: () => void }).onClick();
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(one.event.status).toBe(EventStatus.SENT);
      expect(two.event.status).toBe(EventStatus.SENT);
      expect(requestPaths()).toEqual([
        '/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.encrypted/txn-one',
        '/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.encrypted/txn-two',
      ]);
    } finally {
      act(() => renderer?.unmount());
    }
  });

  it('rejects an unsent local echo reference without keeping the room in backoff', async () => {
    const { mx, room, send, requestPaths } = setup(['$sent']);
    const edit = mx
      .sendEvent(
        room.roomId,
        EventType.RoomMessage,
        {
          msgtype: MsgType.Text,
          body: 'edit',
          'm.new_content': { msgtype: MsgType.Text, body: 'edit' },
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '~unsent' },
        },
        'txn-edit'
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);

    expect(room.getEventForTxnId('txn-edit')?.status).toBe(EventStatus.NOT_SENT);
    expect(await edit).toMatchObject({ message: expect.stringContaining('unsent local echo') });
    expect(requestPaths()).toEqual([]);

    const following = send('txn-following');
    await vi.advanceTimersByTimeAsync(0);
    expect(await following.outcome).toEqual({ event_id: '$sent' });
    expect(following.event.status).toBe(EventStatus.SENT);
  });

  it('retries a message after a dropped connection with the same transaction', async () => {
    const { send, requestPaths } = setup(['offline', '$sent']);
    const { outcome, event } = send();

    await vi.advanceTimersByTimeAsync(0);
    expect(event.status).toBe(EventStatus.SENDING);
    await vi.advanceTimersByTimeAsync(2000);

    expect(await outcome).toEqual({ event_id: '$sent' });
    expect(event.status).toBe(EventStatus.SENT);
    expect(requestPaths()).toEqual([
      '/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.message/txn-1',
      '/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.message/txn-1',
    ]);
  });

  it('retries a lost response body with the same transaction before sending the queued message', async () => {
    const { send, fetchFn, requestPaths } = setup(['$first', '$second']);
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.error(new TypeError('Connection lost while reading the body'));
        },
      },
      { highWaterMark: 0 }
    );
    fetchFn.mockResolvedValueOnce(
      new Response(body, {
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const first = send('txn-1');
    const second = send('txn-2');
    await vi.advanceTimersByTimeAsync(0);

    expect(first.event.status).toBe(EventStatus.SENDING);
    expect(second.event.status).toBe(EventStatus.QUEUED);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);

    expect(await first.outcome).toEqual({ event_id: '$first' });
    expect(await second.outcome).toEqual({ event_id: '$second' });
    expect(first.event.status).toBe(EventStatus.SENT);
    expect(second.event.status).toBe(EventStatus.SENT);
    expect(requestPaths()).toEqual([
      '/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.message/txn-1',
      '/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.message/txn-1',
      '/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.message/txn-2',
    ]);
  });

  it('keeps retrying temporary token refresh failures', async () => {
    const { mx, send } = setup(['$sent']);
    const request = vi
      .spyOn(mx.http, 'authedRequest')
      .mockRejectedValueOnce(new TokenRefreshError(new Error('Refresh temporarily unavailable')));
    const { outcome, event } = send();

    await vi.advanceTimersByTimeAsync(0);
    expect(event.status).toBe(EventStatus.SENDING);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);

    expect(await outcome).toEqual({ event_id: '$sent' });
    expect(event.status).toBe(EventStatus.SENT);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('gives up after the bounded backoff and resends with the same transaction', async () => {
    const { mx, room, send, fetchFn, requestPaths } = setup([
      'offline',
      'offline',
      'offline',
      'offline',
      'offline',
      '$resent',
    ]);
    const { outcome, event } = send();

    await vi.advanceTimersByTimeAsync(2000 + 4000 + 8000 + 16000 - 1);
    expect(event.status).toBe(EventStatus.SENDING);
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toMatchObject({ name: 'ConnectionError' });
    expect(event.status).toBe(EventStatus.NOT_SENT);
    expect(fetchFn).toHaveBeenCalledTimes(5);

    await expect(mx.resendEvent(event, room)).resolves.toEqual({ event_id: '$resent' });
    expect(event.status).toBe(EventStatus.SENT);
    expect(new Set(requestPaths())).toEqual(
      new Set(['/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.message/txn-1'])
    );
  });

  it('replaces an unsent message with the copy the server did receive', async () => {
    const { room, send } = setup(['offline', 'offline', 'offline', 'offline', 'offline']);
    const { outcome, event } = send();
    await vi.advanceTimersByTimeAsync(30000);
    expect(await outcome).toMatchObject({ name: 'ConnectionError' });
    expect(event.status).toBe(EventStatus.NOT_SENT);

    await receiveFromSync(room, 'txn-1', '$received');

    expect(event.getId()).toBe('$received');
    expect(event.status).toBeNull();
    expect(room.getLiveTimeline().getEvents()).toEqual([event]);
  });

  it('keeps the queue going when /sync confirms a message while its retry waits', async () => {
    const { room, send, fetchFn } = setup(['offline', '$second']);
    const first = send('txn-1');
    const second = send('txn-2');
    await vi.advanceTimersByTimeAsync(0);
    expect(second.event.status).toBe(EventStatus.QUEUED);

    // The first attempt reached the server, but its response was lost.
    await receiveFromSync(room, 'txn-1', '$first');
    await vi.advanceTimersByTimeAsync(2000);

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(second.event.status).toBe(EventStatus.SENT);
    expect(await first.outcome).toEqual({ event_id: '$first' });
    expect(await second.outcome).toEqual({ event_id: '$second' });
  });

  it('returns the event ID when /sync confirms a send during its retry encryption lookup', async () => {
    const { mx, room, send, requestPaths } = setup(['offline', 'offline']);
    let finishLookup!: (encrypted: boolean) => void;
    const lookup = new Promise<boolean>((resolve) => {
      finishLookup = resolve;
    });
    const isEncryptionEnabledInRoom = vi
      .fn<CryptoBackend['isEncryptionEnabledInRoom']>()
      .mockResolvedValueOnce(false)
      .mockReturnValueOnce(lookup);
    const backend: Pick<CryptoBackend, 'isEncryptionEnabledInRoom'> = { isEncryptionEnabledInRoom };
    mx['cryptoBackend'] = backend as CryptoBackend;

    const { outcome, event } = send();
    await vi.advanceTimersByTimeAsync(2000);
    expect(isEncryptionEnabledInRoom).toHaveBeenCalledTimes(2);
    expect(requestPaths()).toHaveLength(1);

    // The first PUT arrived. Confirm it while the retry is waiting for the room lookup.
    await receiveFromSync(room, 'txn-1', '$received');
    expect(event.getId()).toBe('$received');
    finishLookup(false);
    await vi.advanceTimersByTimeAsync(0);

    // Even if the retry's response is lost too, /sync confirmed the send.
    expect(await outcome).toEqual({ event_id: '$received' });
    const paths = requestPaths();
    expect(paths.length).toBeLessThanOrEqual(2);
    expect(new Set(paths)).toEqual(
      new Set(['/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.message/txn-1'])
    );
    expect(event.status).toBeNull();
    expect(room.getLiveTimeline().getEvents()).toEqual([event]);
  });

  it.each([
    ['on its last attempt', ['offline', 'offline', 'offline', 'offline'], 30_000, 0],
    ['after the retry window', [], 0, TWO_HOURS_MS],
  ])(
    'counts a message as sent when /sync confirms it before its request fails %s',
    async (_when, failures, untilLastAttemptMs, suspendedMs) => {
      const { room, send, fetchFn, dropPending } = setup([...failures, 'pending', '$second']);
      const first = send('txn-1');
      await vi.advanceTimersByTimeAsync(untilLastAttemptMs);
      vi.setSystemTime(Date.now() + suspendedMs);
      const second = send('txn-2');

      // The request reached the server, then the connection dropped before its response.
      await receiveFromSync(room, 'txn-1', '$first');
      dropPending();
      await vi.advanceTimersByTimeAsync(0);

      expect(fetchFn).toHaveBeenCalledTimes(failures.length + 2);
      expect(second.event.status).toBe(EventStatus.SENT);
      expect(await first.outcome).toEqual({ event_id: '$first' });
      expect(await second.outcome).toEqual({ event_id: '$second' });
    }
  );

  it('gives up within the window when each attempt takes 10 s to fail, as on the iPhone', async () => {
    const { send, fetchFn } = setup(['slow', 'slow', 'slow', 'slow', 'slow']);
    const { outcome, event } = send();

    // Attempts start at 0, 12, 26 and 44 s; a fifth would start at 70 s, past the window.
    await vi.advanceTimersByTimeAsync(54_000 - 1);
    expect(event.status).toBe(EventStatus.SENDING);
    await vi.advanceTimersByTimeAsync(1);

    expect(event.status).toBe(EventStatus.NOT_SENT);
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
    expect(await outcome).toMatchObject({ name: 'ConnectionError' });
  });

  it.each([
    ['while a retry waits', ['offline'], TWO_HOURS_MS],
    ['during an attempt', ['suspended'], 0],
  ])('stops retrying when iOS suspends the app %s', async (_when, responses, suspendedMs) => {
    const { send, fetchFn } = setup([...responses]);
    const { outcome, event } = send();
    await vi.advanceTimersByTimeAsync(0);

    vi.setSystemTime(Date.now() + suspendedMs);
    await vi.advanceTimersByTimeAsync(2000);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(event.status).toBe(EventStatus.NOT_SENT);
    expect(await outcome).toBeInstanceOf(Error);
  });

  it('fails a queued message instead of sending it after iOS suspends the app', async () => {
    const { mx, room, send, fetchFn } = setup(['$resent']);
    let respond!: (response: Response) => void;
    fetchFn.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        })
    );
    const first = send('txn-1');
    const second = send('txn-2');
    await vi.advanceTimersByTimeAsync(0);

    vi.setSystemTime(Date.now() + TWO_HOURS_MS);
    respond(
      new Response(JSON.stringify({ event_id: '$first' }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(second.event.status).toBe(EventStatus.NOT_SENT);
    expect(await first.outcome).toEqual({ event_id: '$first' });
    await expect(mx.resendEvent(second.event, room)).resolves.toEqual({ event_id: '$resent' });
  });

  it('does not retry a message the server rejected', async () => {
    const { send, fetchFn } = setup([403]);
    const { outcome, event } = send();

    await vi.advanceTimersByTimeAsync(0);

    expect(await outcome).toMatchObject({ errcode: 'M_FORBIDDEN' });
    expect(event.status).toBe(EventStatus.NOT_SENT);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each(['link', 'unlink'] as const)(
    'isolates a slow, forbidden %s marker from text',
    async (op) => {
      const { mx, room, send, fetchFn, requestPaths } = setup(['$sent']);
      let respond!: (response: Response) => void;
      fetchFn.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            respond = resolve;
          })
      );
      const root = { id: 'a'.repeat(64), threadId: '$root' };
      const content = linkRecordContent(
        op === 'link'
          ? { ...root, op, peerRoomId: '!peer:example.org', peerThreadId: '$peer' }
          : { ...root, op }
      );
      if (op === 'unlink') {
        room.once(RoomEvent.LocalEchoUpdated, (event) => {
          const wire = { ciphertext: 'test', 'm.relates_to': content['m.relates_to'] };
          event.makeEncrypted(EventType.RoomMessageEncrypted, wire, '', '');
        });
      }
      const marker = mx
        .sendEvent(room.roomId, MINDROOM_THREAD_LINK as never, content as never, 'txn-marker')
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      const text = send();
      await vi.advanceTimersByTimeAsync(0);
      const statusWhilePending = text.event.status;
      respond(Response.json({ errcode: 'M_FORBIDDEN' }, { status: 403 }));
      await vi.advanceTimersByTimeAsync(0);

      expect(await marker).toMatchObject({ errcode: 'M_FORBIDDEN' });
      expect(await text.outcome).toEqual({ event_id: '$sent' });
      expect(statusWhilePending).toBe(EventStatus.SENT);
      const wireType = op === 'unlink' ? EventType.RoomMessageEncrypted : MINDROOM_THREAD_LINK;
      expect(requestPaths()[0]).toContain(`/send/${wireType}/txn-marker`);
    }
  );

  it('does not send an encrypted ring whose lifetime expires during encryption', async () => {
    const { mx, room, requestPaths } = setup(['$late']);
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const encryptEvent = vi.fn(async (event: MatrixEvent) => {
      await new Promise((resolve) => {
        setTimeout(resolve, 2001);
      });
      event.makeEncrypted(EventType.RoomMessageEncrypted, {}, 'curve', 'signing');
    });
    const backend: Pick<CryptoBackend, 'encryptEvent'> = { encryptEvent };
    mx['cryptoBackend'] = backend as CryptoBackend;

    const sending = mx.sendEvent(
      room.roomId,
      EventType.RTCNotification as never,
      {
        notification_type: 'ring',
        lifetime: 2000,
        sender_ts: Date.now(),
        'm.relates_to': { rel_type: RelationType.Reference, event_id: '$membership' },
      } as never,
      'txn-ring'
    );
    const outcome = sending.catch((error: unknown) => error);
    const event = room.getEventForTxnId('txn-ring')!;
    await vi.advanceTimersByTimeAsync(2001);

    expect(encryptEvent).toHaveBeenCalledTimes(1);
    expect(requestPaths()).toEqual([]);
    expect(event.status).toBe(EventStatus.NOT_SENT);
    expect(await outcome).toMatchObject({ message: 'The message retry window has passed.' });
  });

  it('bounds ring retries to the ring lifetime (30 s) instead of 60 s', async () => {
    const { mx, room, fetchFn } = setup(['slow', 'slow', 'slow', 'slow']);
    const txnId = 'txn-ring';
    const sending = mx.sendEvent(
      room.roomId,
      EventType.RTCNotification as never,
      {
        notification_type: 'ring',
        lifetime: 30_000,
        sender_ts: Date.now(),
        'm.relates_to': { rel_type: RelationType.Reference, event_id: '$membership' },
      } as never,
      txnId
    );
    const outcome = sending.catch((error: Error) => error);
    const event = room.getEventForTxnId(txnId)!;

    // Attempts start at 0, 12 and 26 s; a fourth would start at 44 s, past the 30 s ring lifetime.
    await vi.advanceTimersByTimeAsync(36_000 - 1);
    expect(event.status).toBe(EventStatus.SENDING);
    await vi.advanceTimersByTimeAsync(1);

    expect(event.status).toBe(EventStatus.NOT_SENT);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    expect(await outcome).toMatchObject({ name: 'ConnectionError' });
  });

  it('keeps the 60 s retry window for non-ring RTC notifications', async () => {
    const { mx, room, fetchFn } = setup(['slow', 'slow', 'slow', 'slow', 'slow']);
    const txnId = 'txn-group-note';
    const sending = mx.sendEvent(
      room.roomId,
      EventType.RTCNotification as never,
      {
        notification_type: 'notification',
        lifetime: 30_000,
        sender_ts: Date.now(),
        'm.relates_to': { rel_type: RelationType.Reference, event_id: '$membership' },
      } as never,
      txnId
    );
    const outcome = sending.catch((error: Error) => error);
    const event = room.getEventForTxnId(txnId)!;

    // Attempts start at 0, 12, 26 and 44 s (same 60 s window as ordinary messages).
    await vi.advanceTimersByTimeAsync(54_000);

    expect(event.status).toBe(EventStatus.NOT_SENT);
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(await outcome).toMatchObject({ name: 'ConnectionError' });
  });

  it('keeps rings in their own queue so an expired ring does not reject a queued text message', async () => {
    vi.useFakeTimers();
    let finishFirstText!: () => void;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/_matrix/client/versions')) throw new TypeError('Load failed');
      if (url.includes('org.matrix.msc4075.rtc.notification')) {
        await new Promise((resolve) => {
          setTimeout(resolve, 10_000);
        });
        throw new TypeError('Load failed');
      }
      if (url.endsWith('/txn-text-1')) {
        await new Promise<void>((resolve) => {
          finishFirstText = resolve;
        });
        return new Response(JSON.stringify({ event_id: '$text-1' }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ event_id: '$text-2' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const mx = createMatrixClient({
      baseUrl: 'https://matrix.example',
      userId: '@alice:example.org',
      accessToken: 'token',
      fetchFn,
    });
    const room = new Room('!room:example.org', mx, '@alice:example.org', {
      pendingEventOrdering: PendingEventOrdering.Chronological,
    });
    mx.store.storeRoom(room);

    const ringSending = mx.sendEvent(
      room.roomId,
      EventType.RTCNotification as never,
      {
        notification_type: 'ring',
        lifetime: 30_000,
        sender_ts: Date.now(),
        'm.relates_to': { rel_type: RelationType.Reference, event_id: '$membership' },
      } as never,
      'txn-ring'
    );
    const ringOutcome = ringSending.catch((error: Error) => error);
    const firstText = mx.sendMessage(
      room.roomId,
      { msgtype: MsgType.Text, body: 'in flight' },
      'txn-text-1'
    );
    const queuedText = mx.sendMessage(
      room.roomId,
      { msgtype: MsgType.Text, body: 'queued behind' },
      'txn-text-2'
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(room.getEventForTxnId('txn-text-2')?.status).toBe(EventStatus.QUEUED);

    // Let the ring exhaust its 30 s window and clear its own queue while text-2 is still queued.
    await vi.advanceTimersByTimeAsync(36_000);
    expect(await ringOutcome).toMatchObject({ name: 'ConnectionError' });
    expect(room.getEventForTxnId('txn-ring')?.status).toBe(EventStatus.NOT_SENT);
    expect(room.getEventForTxnId('txn-text-2')?.status).toBe(EventStatus.QUEUED);

    finishFirstText();
    await vi.advanceTimersByTimeAsync(0);
    expect(await firstText).toEqual({ event_id: '$text-1' });
    expect(await queuedText).toEqual({ event_id: '$text-2' });
    expect(room.getEventForTxnId('txn-text-2')?.status).toBe(EventStatus.SENT);
  });

  it('rejects a ring retry at exact expiry', async () => {
    const { mx, room, fetchFn } = setup(['offline', '$late']);
    const start = Date.now();
    const sending = mx.sendEvent(
      room.roomId,
      EventType.RTCNotification as never,
      {
        notification_type: 'ring',
        lifetime: 2_000,
        sender_ts: start,
        'm.relates_to': { rel_type: RelationType.Reference, event_id: '$membership' },
      } as never,
      'txn-ring-exact'
    );
    const outcome = sending.catch((error: Error) => error);

    // First attempt fails immediately at t=0; retry backoff is 2_000 ms, landing right at expiry.
    await vi.advanceTimersByTimeAsync(0);

    expect(await outcome).toMatchObject({ name: 'ConnectionError' });
    expect(room.getEventForTxnId('txn-ring-exact')?.status).toBe(EventStatus.NOT_SENT);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives each ring its own queue so an expired ring does not reject a later redial ring', async () => {
    vi.useFakeTimers();
    let ringBAttempts = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/_matrix/client/versions')) throw new TypeError('Load failed');
      if (url.endsWith('/txn-ring-a')) {
        await new Promise((resolve) => {
          setTimeout(resolve, 10_000);
        });
        throw new TypeError('Load failed');
      }
      if (url.endsWith('/txn-ring-b')) {
        ringBAttempts += 1;
        await new Promise((resolve) => {
          setTimeout(resolve, 10_000);
        });
        if (ringBAttempts === 1) throw new TypeError('Load failed');
        return new Response(JSON.stringify({ event_id: '$ring-b' }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new TypeError(`Unexpected request: ${url}`);
    });
    const mx = createMatrixClient({
      baseUrl: 'https://matrix.example',
      userId: '@alice:example.org',
      accessToken: 'token',
      fetchFn,
    });
    const room = new Room('!room:example.org', mx, '@alice:example.org', {
      pendingEventOrdering: PendingEventOrdering.Chronological,
    });
    mx.store.storeRoom(room);

    const ringA = mx
      .sendEvent(
        room.roomId,
        EventType.RTCNotification as never,
        {
          notification_type: 'ring',
          lifetime: 30_000,
          sender_ts: Date.now(),
          'm.relates_to': { rel_type: RelationType.Reference, event_id: '$membership-a' },
        } as never,
        'txn-ring-a'
      )
      .catch((error: Error) => error);

    // Redial starts 20 s later while ring A is still retrying; ring A expires at 36 s,
    // while ring B's retry succeeds at 42 s (22 s into ring B's own 30 s lifetime).
    await vi.advanceTimersByTimeAsync(20_000);
    const ringB = mx.sendEvent(
      room.roomId,
      EventType.RTCNotification as never,
      {
        notification_type: 'ring',
        lifetime: 30_000,
        sender_ts: Date.now(),
        'm.relates_to': { rel_type: RelationType.Reference, event_id: '$membership-b' },
      } as never,
      'txn-ring-b'
    );

    await vi.advanceTimersByTimeAsync(25_000);

    expect(await ringA).toMatchObject({ name: 'ConnectionError' });
    expect(room.getEventForTxnId('txn-ring-a')?.status).toBe(EventStatus.NOT_SENT);
    expect(await ringB).toEqual({ event_id: '$ring-b' });
    expect(room.getEventForTxnId('txn-ring-b')?.status).toBe(EventStatus.SENT);
  });
});

describe('createMatrixClient', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('tracks whether its requests reach the homeserver', async () => {
    vi.useFakeTimers();
    const baseFetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const mx = createMatrixClient({
      baseUrl: 'https://matrix.example',
      accessToken: 'token',
      userId: '@alice:matrix.example',
      fetchFn: baseFetch,
    });

    const seen = { unreachable: false };
    const Observer = ({ client }: { client: MatrixClient }) => {
      seen.unreachable = useHomeserverUnreachable(client);
      return null;
    };
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(React.createElement(Observer, { client: mx }));
    });

    await act(async () => {
      await expect(mx.sendTyping('!room:matrix.example', true, 1000)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(seen.unreachable).toBe(true);

    await act(async () => {
      await mx.sendTyping('!room:matrix.example', false, 0);
    });
    expect(seen.unreachable).toBe(false);
    act(() => renderer.unmount());
  });
});
