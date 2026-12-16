import {
  createClient,
  EventType,
  KnownMembership,
  MatrixEvent,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import { discoverThreadLinks } from '../../event-store/thread-links/threadLinkHistory';
import {
  observeThreadLinks,
  threadLinkIndex,
} from '../../event-store/thread-links/threadLinkIndex';
import { isRecord } from '../../lib/isRecord';
import { markClientClosed, markClientDeactivated } from '../../matrix/client/closeClient';
import { linkRecordContent, MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { NATIVE_APP_WEB_ORIGIN } from '../../native/nativeAppOrigin';
import { deferred } from '../open/test-utils/deferred';
import { addThreadLink, resolvePastedThread, unlinkThreads } from './threadLinkActions';

const sender = '@casey:example.org';
const first = { roomId: '!planning:example.org', threadId: '$planning' };
const second = { roomId: '!notes:example.org', threadId: '$notes' };

function setup() {
  const mx = createClient({ baseUrl: 'https://example.org', userId: sender });
  const rooms = [first, second].map(({ roomId }) => {
    const room = new Room(roomId, mx, sender);
    room.updateMyMembership(KnownMembership.Join);
    mx.store.storeRoom(room);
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

it('sends only local root references, and removes a pair when either room accepts the unlink', async () => {
  const { mx, send } = setup();
  const signal = new AbortController().signal;
  await addThreadLink(mx, first, second, signal);
  expect(send).toHaveBeenCalledTimes(2);
  const content: unknown = send.mock.calls[0]?.[2];
  const id = isRecord(content) ? content.id : undefined;
  expect(id).toMatch(/^[a-f0-9]{64}$/);
  [first, second].forEach(({ roomId, threadId }, index) => {
    expect(send.mock.calls[index]?.slice(0, 3)).toEqual([
      roomId,
      MINDROOM_THREAD_LINK,
      {
        id,
        v: 1,
        op: 'link',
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
  expect(send).toHaveBeenCalledTimes(4);
  expect(threadLinkIndex(mx).connections(first)).toEqual([]);
  expect(threadLinkIndex(mx).connections(second)).toEqual([]);
});

const olderId = 'a'.repeat(64);
function seedOlderPair({ mx, rooms, relations }: ReturnType<typeof setup>) {
  const marker = ({ roomId, threadId }: typeof first, eventId: string) => ({
    room_id: roomId,
    event_id: eventId,
    sender,
    origin_server_ts: 1,
    unsigned: {},
    type: MINDROOM_THREAD_LINK,
    content: linkRecordContent({ threadId, id: olderId, op: 'link' }),
  });
  threadLinkIndex(mx).record(new MatrixEvent(marker(first, '$olderHere')));
  rooms[1]!.currentState.setStateEvents([
    new MatrixEvent({
      room_id: second.roomId,
      type: EventType.RoomEncryption,
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    }),
  ]);
  const other = marker(second, '$olderThere');
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (e) => {
    if (e.getId() === other.event_id) e['setClearData']({ clearEvent: other });
  });
  // The counterpart is outside the recent room window but on its root page.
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
  await discoverThreadLinks(mx, rooms[1]!, second.threadId, signal);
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
