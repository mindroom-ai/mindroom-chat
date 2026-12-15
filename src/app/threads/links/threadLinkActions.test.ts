import {
  ClientEvent,
  createClient,
  EventStatus,
  EventType,
  MatrixError,
  MatrixEvent,
  Method,
  PendingEventOrdering,
  RelationType,
  Room,
} from 'matrix-js-sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import { recordThreadLinkHistory } from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { isRecord } from '../../lib/isRecord';
import { NATIVE_APP_WEB_ORIGIN } from '../../native/nativeAppOrigin';
import {
  contentBytes,
  getLongTextSource,
  MAX_EVENT_CONTENT_BYTES,
} from '../../matrix/protocol/longText';
import { MINDROOM_THREAD_ORIGIN } from '../../matrix/protocol/threadLinks';
import { deferred } from '../open/test-utils/deferred';
import { resolvePastedThread, startLinkedThread } from './threadLinkActions';

const alias = '#directory:example.org';
const aliasLink = 'https://matrix.to/#/%23directory:example.org/$root';

function setup() {
  const userId = '@reader:example.org';
  const roomId = '!room:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId, {
    pendingEventOrdering: PendingEventOrdering.Detached,
  });
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  const root = new MatrixEvent({
    event_id: '$root',
    type: 'm.room.message',
    room_id: roomId,
    sender: userId,
    origin_server_ts: 1,
    content: { msgtype: 'm.text', body: 'The original thread' },
  });
  return { mx, room, roomId, root };
}

it('opens pasted thread links and indexes live backlinks without URL.canParse', async () => {
  const original = Object.getOwnPropertyDescriptor(URL, 'canParse');
  Object.defineProperty(URL, 'canParse', { value: undefined, configurable: true });
  onTestFinished(() => {
    if (original) Object.defineProperty(URL, 'canParse', original);
    else Reflect.deleteProperty(URL, 'canParse');
  });

  const { mx, roomId, root } = setup();
  const directory = vi
    .spyOn(mx.http, 'authedRequest')
    .mockResolvedValue({ room_id: roomId, servers: ['example.org'] });
  const visit = new AbortController();
  onTestFinished(() => visit.abort());
  onTestFinished(recordThreadLinkHistory(mx));
  mx.emit(ClientEvent.Event, root);
  mx.emit(
    ClientEvent.Event,
    new MatrixEvent({
      ...root.event,
      event_id: '$citation',
      content: { msgtype: 'm.text', body: `See https://matrix.to/#/${roomId}/$root` },
    })
  );
  mx.emit(
    ClientEvent.Event,
    new MatrixEvent({
      ...root.event,
      event_id: '$aliasCitation',
      content: { msgtype: 'm.text', body: `See ${aliasLink}` },
    })
  );

  const endpoint = { roomId, threadId: '$root' };
  await expect(
    resolvePastedThread(
      mx,
      `${NATIVE_APP_WEB_ORIGIN}/threads/${roomId}?threadId=$root`,
      visit.signal
    )
  ).resolves.toEqual(endpoint);
  expect(threadLinkIndex(mx).connections(endpoint)).toMatchObject([
    { other: { threadId: '$citation' }, evidence: [{ kind: 'reference', there: '$citation' }] },
  ]);
  expect(directory).not.toHaveBeenCalled();
});

it.each(['directory', 'advertised'])(
  'opens a pasted permalink using the %s alias',
  async (kind) => {
    const { mx, room, roomId, root } = setup();
    if (kind === 'advertised') {
      room.currentState.setStateEvents([
        new MatrixEvent({
          type: EventType.RoomCanonicalAlias,
          state_key: '',
          room_id: roomId,
          content: { alt_aliases: [alias] },
        }),
      ]);
    }
    const directory = vi
      .spyOn(mx.http, 'authedRequest')
      .mockResolvedValue({ room_id: roomId, servers: ['example.org'] });
    const read = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root.event);
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const { signal } = new AbortController();

    await expect(resolvePastedThread(mx, aliasLink, signal)).resolves.toEqual({
      roomId,
      threadId: '$root',
    });
    if (kind === 'directory') {
      expect(directory).toHaveBeenCalledExactlyOnceWith(
        Method.Get,
        '/directory/room/%23directory%3Aexample.org',
        undefined,
        undefined,
        expect.objectContaining({ abortSignal: expect.any(AbortSignal) })
      );
    } else expect(directory).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledExactlyOnceWith(
      roomId,
      '$root',
      expect.objectContaining({ abortSignal: signal })
    );
  }
);

it.each(['an unjoined room', 'an aborted paste'])('does not read events for %s', async (kind) => {
  const { mx, room, roomId } = setup();
  const directory = vi
    .spyOn(mx.http, 'authedRequest')
    .mockResolvedValue({ room_id: roomId, servers: ['example.org'] });
  const read = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue({});
  const visit = new AbortController();
  if (kind === 'an unjoined room') room.updateMyMembership('invite');

  const target = resolvePastedThread(mx, aliasLink, visit.signal);
  if (kind === 'an aborted paste') visit.abort();

  await expect(target).resolves.toBeUndefined();
  expect(directory).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});

it('does not start a linked thread from a redacted reply', async () => {
  const { mx, roomId, root } = setup();
  const index = threadLinkIndex(mx);
  const reply = new MatrixEvent({
    ...root.event,
    event_id: '$reply',
    content: {
      msgtype: 'm.text',
      body: 'The selected reply',
      'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
    },
  });
  index.record(root);
  index.record(reply);
  index.record(
    new MatrixEvent({
      ...root.event,
      event_id: '$redaction',
      type: EventType.RoomRedaction,
      redacts: '$reply',
      content: {},
    })
  );
  const send = vi.spyOn(mx, 'sendMessage').mockResolvedValue({ event_id: '$newRoot' });

  await expect(
    startLinkedThread(mx, { roomId, threadId: '$root', event: reply }, 'A new conversation')
  ).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

const largeBody = '0123456789\n'.repeat(8_000).trimEnd();

it('uploads the entire first message, and sends a bounded preview with the same origin', async () => {
  const { mx, roomId, root } = setup();
  const send = vi.spyOn(mx, 'sendMessage').mockResolvedValue({ event_id: '$newRoot' });
  const uploads: Blob[] = [];
  vi.spyOn(mx, 'uploadContent').mockImplementation(async (file) => {
    uploads.push(file as Blob);
    return { content_uri: 'mxc://example.org/first-message' };
  });
  const origin = { v: 1, thread_id: '$root', event_id: '$root' };
  const pending = startLinkedThread(mx, { roomId, threadId: '$root', event: root }, largeBody);
  expect(send).not.toHaveBeenCalled();
  await expect(pending).resolves.toEqual({ event_id: '$newRoot' });
  expect(uploads).toHaveLength(1);
  expect(JSON.parse(await uploads[0]!.text())).toEqual({
    msgtype: 'm.text',
    body: largeBody,
    [MINDROOM_THREAD_ORIGIN]: origin,
  });
  expect(send).toHaveBeenCalledOnce();
  // The spy's type reflects the threaded overload; this call sends a root, with content second.
  const sent: unknown = send.mock.calls[0]?.[1];
  if (!isRecord(sent)) throw new Error('Expected a root message content object');
  expect(sent).toMatchObject({ msgtype: 'm.file', [MINDROOM_THREAD_ORIGIN]: origin });
  expect(contentBytes(sent)).toBeLessThan(MAX_EVENT_CONTENT_BYTES);
  expect(getLongTextSource(sent)).toMatchObject({
    mxcUri: 'mxc://example.org/first-message',
    isV2ContentJson: true,
  });
});

it.each(['left', 'redacted', 'cancelled'])(
  'does not send if the source was %s during upload',
  async (change) => {
    const { mx, room, roomId, root } = setup();
    const send = vi.spyOn(mx, 'sendMessage').mockResolvedValue({ event_id: '$newRoot' });
    const upload = deferred<{ content_uri: string }>();
    const started = deferred<void>();
    vi.spyOn(mx, 'uploadContent').mockImplementation(async () => {
      started.resolve();
      return upload.promise;
    });
    const visit = new AbortController();
    const pending = startLinkedThread(
      mx,
      { roomId, threadId: '$root', event: root },
      largeBody,
      visit.signal
    );
    expect(send).not.toHaveBeenCalled();
    await started.promise;
    if (change === 'left') room.updateMyMembership('leave');
    else if (change === 'cancelled') visit.abort();
    else
      threadLinkIndex(mx).record(
        new MatrixEvent({
          ...root.event,
          event_id: '$redaction',
          type: EventType.RoomRedaction,
          redacts: '$root',
          content: {},
        })
      );
    upload.resolve({ content_uri: 'mxc://example.org/first-message' });
    await expect(pending).rejects.toThrow(change === 'cancelled' ? /abort/i : 'Unavailable source');
    expect(send).not.toHaveBeenCalled();
  }
);

it('discards the failed first-message echo before the form can retry', async () => {
  const { mx, room, roomId, root } = setup();
  threadLinkIndex(mx).record(root);
  const cancel = vi.spyOn(mx, 'cancelPendingEvent');
  const send = vi
    .spyOn(mx.http, 'authedRequest')
    .mockRejectedValueOnce(new MatrixError({ errcode: 'M_FORBIDDEN', error: 'Send failed' }, 403))
    .mockResolvedValueOnce({ event_id: '$newRoot' });
  const source = { roomId, threadId: '$root', event: root };

  const message = vi.spyOn(mx, 'sendMessage');
  const first = startLinkedThread(mx, source, 'A new conversation');
  expect(message).toHaveBeenCalledOnce(); // No await before a small message starts sending.
  await expect(first).rejects.toThrow('Send failed');
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(cancel.mock.calls[0]?.[0].status).toBe(EventStatus.CANCELLED);
  expect(room.getPendingEvents()).toEqual([]);

  await expect(startLinkedThread(mx, source, 'A new conversation')).resolves.toEqual({
    event_id: '$newRoot',
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0]?.[1]).not.toEqual(send.mock.calls[1]?.[1]);
  expect(room.getPendingEvents().map((event) => event.getId())).toEqual(['$newRoot']);
});
