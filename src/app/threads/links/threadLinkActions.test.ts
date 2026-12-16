import { createClient, KnownMembership, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { isRecord } from '../../lib/isRecord';
import { MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { NATIVE_APP_WEB_ORIGIN } from '../../native/nativeAppOrigin';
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
  let sent = 0;
  const send = vi
    .spyOn(mx, 'sendEvent')
    .mockImplementation(async () => ({ event_id: `$sent${sent++}` }));
  return { mx, rooms, fetch, send };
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
