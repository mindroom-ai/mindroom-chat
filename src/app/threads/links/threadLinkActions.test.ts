import {
  createClient,
  EventStatus,
  EventType,
  KnownMembership,
  MatrixEvent,
  Room,
  RoomEvent,
  type IContent,
} from 'matrix-js-sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import { resolveThreadLinks } from '../../event-store/thread-links/threadLinkHistory';
import {
  observeThreadLinks,
  threadLinkIndex,
} from '../../event-store/thread-links/threadLinkIndex';
import { threadForkContent } from '../../event-store/threads/threadFork';
import { isRecord } from '../../lib/isRecord';
import { markClientClosed, markClientDeactivated } from '../../matrix/client/closeClient';
import { linkRecordContent, MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { NATIVE_APP_WEB_ORIGIN } from '../../native/nativeAppOrigin';
import { deferred } from '../open/test-utils/deferred';
import { observeNewForkLinks } from './observeNewForkLinks';
import { addThreadLink, resolvePastedThread, unlinkThreads } from './threadLinkActions';

const sender = '@casey:example.org';
const first = { roomId: '!planning:example.org', threadId: '$planning' };
const second = { roomId: '!notes:example.org', threadId: '$notes' };
const megolm = 'm.megolm.v1.aes-sha2';

function setup() {
  const mx = createClient({ baseUrl: 'https://example.org', userId: sender });
  const rooms = [first, second].map(({ roomId }) => {
    const room = new Room(roomId, mx, sender);
    room.updateMyMembership(KnownMembership.Join);
    mx.store.storeRoom(room);
    mx.reEmitter.reEmit(room, [RoomEvent.LocalEchoUpdated]);
    return room;
  });
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockImplementation(async (roomId, eventId) => ({
    event_id: eventId,
    room_id: roomId,
    sender,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'A message' },
  }));
  const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  let sent = 0;
  const send = vi
    .spyOn(mx, 'sendEvent')
    .mockImplementation(async () => ({ event_id: `$sent${sent++}` }));
  return { mx, rooms, fetch, relations, send };
}

it('writes reciprocal v2 markers and cancels them when either room accepts a peer-free unlink', async () => {
  const { mx, send } = setup();
  const signal = new AbortController().signal;
  await addThreadLink(mx, first, second, signal);
  expect(send).toHaveBeenCalledTimes(2);
  const content: unknown = send.mock.calls[0]?.[2];
  const id = isRecord(content) ? content.id : undefined;
  expect(id).toMatch(/^[a-f0-9]{64}$/);
  [first, second].forEach(({ roomId, threadId }, index) => {
    const peer = index === 0 ? second : first;
    expect(send.mock.calls[index]?.slice(0, 3)).toEqual([
      roomId,
      MINDROOM_THREAD_LINK,
      {
        id,
        v: 2,
        op: 'link',
        peer_room_id: peer.roomId,
        peer_thread_id: peer.threadId,
        'io.mindroom.suppress_push': true,
        'm.relates_to': { rel_type: 'm.reference', event_id: threadId },
      },
    ]);
  });
  expect(threadLinkIndex(mx).connections(first)).toEqual([{ other: second, ids: [id] }]);
  // Repeated requests for an already visible pair don't write duplicates.
  await addThreadLink(mx, first, second, signal);
  expect(send).toHaveBeenCalledTimes(2);
  send.mockRejectedValueOnce(new Error('Room cannot be written'));
  await unlinkThreads(mx, first, second);
  expect(send.mock.calls.slice(2).map(([, , marker]) => marker)).toEqual(
    [first, second].map(({ threadId }) => ({
      v: 2,
      op: 'unlink',
      id,
      'io.mindroom.suppress_push': true,
      'm.relates_to': { rel_type: 'm.reference', event_id: threadId },
    }))
  );
  expect(threadLinkIndex(mx).connections(first)).toEqual([]);
  expect(threadLinkIndex(mx).connections(second)).toEqual([]);
});

function pendingMessage(room: Room, content: IContent, status: EventStatus = EventStatus.SENDING) {
  const event = new MatrixEvent({
    event_id: `~${room.roomId}:txn`,
    room_id: room.roomId,
    sender,
    type: EventType.RoomMessage,
    content,
  });
  event.setTxnId('txn');
  event.setStatus(status);
  room.addPendingEvent(event, 'txn');
  return event;
}

function markEncrypted(room: Room) {
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: room.roomId,
      type: EventType.RoomEncryption,
      state_key: '',
      content: { algorithm: megolm },
    }),
  ]);
}

const forkAtReply = (room: Room) =>
  threadForkContent({ ...first, eventId: '$cutoff' }, room.roomId);

it.each([false, true])(
  'links an acknowledged fork to its parent root, not the cutoff (encrypted cross-room media: %s)',
  async (crossRoom) => {
    const { mx, rooms, fetch, send } = setup();
    const room = rooms[crossRoom ? 1 : 0]!;
    const fork = { roomId: room.roomId, threadId: '$newFork' };
    onTestFinished(observeNewForkLinks(mx));
    const content = {
      msgtype: crossRoom ? 'm.file' : 'm.text',
      body: crossRoom ? 'notes.pdf' : 'New fork',
      ...forkAtReply(room),
    };
    const echo = pendingMessage(room, content);
    expect(fetch).not.toHaveBeenCalled();
    const remoteEcho = () =>
      new MatrixEvent({
        ...echo.event,
        event_id: fork.threadId,
        unsigned: { transaction_id: 'txn' },
      });

    // The send response can come first (SENT), or /sync can already have acknowledged it.
    if (crossRoom) {
      markEncrypted(room);
      const wire = { algorithm: megolm, ciphertext: 'opaque' };
      echo.makeEncrypted(EventType.RoomMessageEncrypted, wire, '', '');
      expect(echo.getOriginalContent()).toEqual(content);
      const fetchOther = fetch.getMockImplementation()!;
      fetch.mockImplementation(async (...args) =>
        args[1] === fork.threadId ? remoteEcho().event : fetchOther(...args)
      );
      type CryptoBackend = Parameters<MatrixEvent['attemptDecryption']>[0];
      const clear = deferred<Awaited<ReturnType<CryptoBackend['decryptEvent']>>>();
      const decryptEvent = vi.fn<CryptoBackend['decryptEvent']>(() => clear.promise);
      const crypto: Pick<CryptoBackend, 'decryptEvent'> = { decryptEvent };
      mx['cryptoBackend'] = crypto as CryptoBackend;

      room.updatePendingEvent(echo, EventStatus.SENT, fork.threadId);
      await vi.waitFor(() =>
        expect(fetch).toHaveBeenCalledWith(fork.roomId, fork.threadId, {
          abortSignal: expect.any(AbortSignal),
        })
      );
      await vi.waitFor(() => expect(decryptEvent).toHaveBeenCalledOnce());
      const [fetched] = decryptEvent.mock.calls[0]!;
      expect(fetched).not.toBe(echo);
      expect(fetched.getOriginalContent()).toEqual(wire);
      expect(send).not.toHaveBeenCalled();
      clear.resolve({ clearEvent: { type: EventType.RoomMessage, content } });
    } else room.handleRemoteEcho(remoteEcho(), echo);
    await vi.waitFor(() => expect(threadLinkIndex(mx).connectionTo(first, fork)).toBeDefined());
    expect(send.mock.calls.map((call) => call.slice(0, 3))).toEqual(
      [first, fork].map(({ roomId, threadId }) => [
        roomId,
        MINDROOM_THREAD_LINK,
        expect.objectContaining({
          'm.relates_to': { rel_type: 'm.reference', event_id: threadId },
        }),
      ])
    );

    await unlinkThreads(mx, first, fork);
    fetch.mockClear();
    send.mockClear();
    room.handleRemoteEcho(remoteEcho(), echo);
    await vi.dynamicImportSettled();
    expect(fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  }
);

it('does not hold up a restored fork Retry when a link marker is slow and rejected', async () => {
  const { mx, rooms, send } = setup();
  const room = rooms[1]!;
  const sent = { event_id: '$retried' };
  onTestFinished(observeNewForkLinks(mx));
  const echo = pendingMessage(
    room,
    { msgtype: 'm.text', body: 'Restored fork', ...forkAtReply(room) },
    EventStatus.NOT_SENT
  );
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue(sent);
  const marker = deferred<typeof sent>();
  send.mockReturnValueOnce(marker.promise);
  expect(send).not.toHaveBeenCalled();

  await expect(mx.resendEvent(echo, room)).resolves.toEqual(sent);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  marker.reject(new Error('Cannot write thread link'));
  expect(room.findEventById(sent.event_id)).toBe(echo);
});

it('does not link a historical fork, a pasted URL, or an edit of a fork root', async () => {
  const { mx, rooms, fetch, send } = setup();
  const room = rooms[1]!;
  const otherRoom = rooms[0]!;
  onTestFinished(observeNewForkLinks(mx));
  const forkContent = { msgtype: 'm.text', body: 'An existing fork', ...forkAtReply(room) };
  await room.addLiveEvents(
    [
      new MatrixEvent({
        event_id: '$existing',
        room_id: room.roomId,
        sender,
        type: EventType.RoomMessage,
        content: forkContent,
      }),
    ],
    { addToState: false }
  );
  otherRoom.updatePendingEvent(
    pendingMessage(otherRoom, {
      msgtype: 'm.text',
      body: `https://matrix.to/#/${room.roomId}/$existing`,
    }),
    EventStatus.SENT,
    '$url'
  );
  const edit = pendingMessage(room, {
    ...forkContent,
    'm.relates_to': { rel_type: 'm.replace', event_id: '$existing' },
  });
  room.updatePendingEvent(edit, EventStatus.SENT, '$edit');
  await vi.dynamicImportSettled();
  expect(fetch).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('does not trust a SENT echo when the server denies reading that root', async () => {
  const { mx, rooms, fetch, send } = setup();
  const room = rooms[1]!;
  const event = pendingMessage(room, { msgtype: 'm.text', body: 'New fork' });
  room.updatePendingEvent(event, EventStatus.SENT, second.threadId);
  fetch.mockRejectedValue(new Error('Cannot read root'));
  const signal = new AbortController().signal;
  await expect(addThreadLink(mx, first, second, signal)).rejects.toThrow('Cannot read root');
  expect(fetch).toHaveBeenCalledWith(second.roomId, second.threadId, {
    abortSignal: expect.any(AbortSignal),
  });
  expect(send).not.toHaveBeenCalled();
});

const olderId = 'a'.repeat(64);
function seedOlderPair({ mx, rooms, relations }: ReturnType<typeof setup>) {
  const marker = ({ roomId, threadId }: typeof first, peer: typeof first, eventId: string) => ({
    room_id: roomId,
    event_id: eventId,
    sender,
    origin_server_ts: 1,
    unsigned: {},
    type: MINDROOM_THREAD_LINK,
    content: linkRecordContent({
      threadId,
      id: olderId,
      op: 'link',
      peerRoomId: peer.roomId,
      peerThreadId: peer.threadId,
    }),
  });
  threadLinkIndex(mx).record(new MatrixEvent(marker(first, second, '$olderHere')));
  markEncrypted(rooms[1]!);
  const other = marker(second, first, '$olderThere');
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (e) => {
    if (e.getId() === other.event_id) e['setClearData']({ clearEvent: other });
  });
  // The encrypted counterpart is discoverable on its root page.
  const wire = {
    ...other,
    type: EventType.RoomMessageEncrypted,
    content: {
      ciphertext: 'opaque',
      'm.relates_to': { rel_type: 'm.reference', event_id: second.threadId },
    },
  };
  relations.mockImplementation(async (roomId, root, kind, type) => {
    if (roomId === first.roomId) throw new Error('This relations lookup was denied');
    return {
      chunk: root === second.threadId && kind === 'm.reference' && type === null ? [wire] : [],
    };
  });
}

it('reuses an older encrypted pair when linking its known roots again', async () => {
  const state = setup();
  const { mx, send } = state;
  seedOlderPair(state);
  const index = threadLinkIndex(mx);
  expect(index.connections(first)).toEqual([]);
  const signal = new AbortController().signal;
  await addThreadLink(mx, first, second, signal);
  expect(index.connections(first)).toEqual([{ other: second, ids: [olderId] }]);
  expect(send).not.toHaveBeenCalled();
});

it('keeps an older encrypted pair removed when its other thread is visited', async () => {
  const state = setup();
  const { mx, rooms } = state;
  const signal = new AbortController().signal;
  await addThreadLink(mx, first, second, signal);
  seedOlderPair(state);
  await unlinkThreads(mx, first, second);
  await resolveThreadLinks(mx, rooms[1]!, second.threadId, signal);
  expect(threadLinkIndex(mx).connections(second)).toEqual([]);
});

it.each([
  ['add', 'close'],
  ['add', 'rejoin'],
  ['unlink', 'close'],
  ['unlink', 'deactivate'],
  ['unlink', 'rejoin'],
] as const)('%s cannot send through a %s during root history lookup', async (op, transition) => {
  const { mx, rooms, relations, send } = setup();
  onTestFinished(observeThreadLinks(mx));
  const add = () => addThreadLink(mx, first, second, new AbortController().signal);
  if (op === 'unlink') await add();
  send.mockClear();
  const page = deferred<{ chunk: [] }>();
  relations.mockClear().mockReturnValueOnce(page.promise);
  const result = Promise.allSettled([op === 'add' ? add() : unlinkThreads(mx, first, second)]);
  await vi.waitFor(() => expect(relations).toHaveBeenCalled());

  if (transition === 'close') markClientClosed(mx);
  else if (transition === 'deactivate') markClientDeactivated(mx);
  else {
    const room = rooms[1]!;
    room.updateMyMembership(KnownMembership.Leave);
    mx.emit(RoomEvent.MyMembership, room, KnownMembership.Leave, KnownMembership.Join);
    room.updateMyMembership(KnownMembership.Join);
  }
  page.resolve({ chunk: [] });

  const [outcome] = await result;
  const survives = op === 'unlink' && transition === 'rejoin';
  expect(send.mock.calls.map(([roomId]) => roomId)).toEqual(survives ? [first.roomId] : []);
  expect(outcome?.status).toBe(survives ? 'fulfilled' : 'rejected');
});

it('does not publish a failed pair or send a marker for a non-root endpoint', async () => {
  const { mx, fetch, send } = setup();
  const signal = new AbortController().signal;
  send.mockRejectedValueOnce(new Error('Lost connection'));
  await expect(addThreadLink(mx, first, second, signal)).rejects.toThrow('Incomplete thread link');
  expect(threadLinkIndex(mx).connections(first)).toEqual([]);
  send.mockClear();
  fetch.mockResolvedValueOnce({
    event_id: first.threadId,
    room_id: first.roomId,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'This is a reply',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$elsewhere' },
    },
  });
  await expect(addThreadLink(mx, first, second, signal)).rejects.toThrow('Unavailable thread');
  expect(send).not.toHaveBeenCalled();
});

it('aborts the sibling endpoint fetch when parallel validation fails', async () => {
  const { mx, fetch, send } = setup();
  const cancelled = vi.fn();
  fetch.mockRejectedValueOnce(new Error('Root lookup failed'));
  fetch.mockImplementationOnce(
    (_roomId, _eventId, options) =>
      new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener('abort', () => {
          cancelled();
          reject(new Error('Sibling fetch aborted'));
        });
      })
  );
  const signal = new AbortController().signal;
  await expect(addThreadLink(mx, first, second, signal)).rejects.toThrow('Root lookup failed');
  expect(cancelled).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it('resolves a pasted reply permalink without using its server hints or crossing membership', async () => {
  const { mx, rooms, fetch } = setup();
  const signal = new AbortController().signal;
  const url = `${NATIVE_APP_WEB_ORIGIN}/${second.roomId}/$reply?via=example.org`;
  fetch.mockResolvedValueOnce({
    room_id: second.roomId,
    event_id: '$reply',
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'A reply',
      'm.relates_to': { rel_type: 'm.thread', event_id: second.threadId },
    },
  });
  await expect(resolvePastedThread(mx, `${url}&threadId=$other`, signal)).resolves.toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  await expect(resolvePastedThread(mx, url, signal)).resolves.toEqual(second);
  rooms[1]?.updateMyMembership(KnownMembership.Leave);
  await expect(resolvePastedThread(mx, url, signal)).resolves.toBeUndefined();
  expect(fetch).toHaveBeenCalledOnce();
});

it('rejects ignored authors in pasted messages and endpoint validation', async () => {
  const { mx, fetch, send } = setup();
  const signal = new AbortController().signal;
  const ignored = '@ignored:example.org';
  vi.spyOn(mx, 'getIgnoredUsers').mockReturnValue([ignored]);
  const root = { event_id: first.threadId, sender: ignored, type: 'm.room.message' };
  fetch.mockResolvedValueOnce(root);
  await expect(
    resolvePastedThread(mx, `${NATIVE_APP_WEB_ORIGIN}/${first.roomId}/${first.threadId}`, signal)
  ).resolves.toBeUndefined();
  fetch.mockResolvedValueOnce(root);
  await expect(addThreadLink(mx, first, second, signal)).rejects.toThrow('Unavailable thread');
  expect(send).not.toHaveBeenCalled();
});
