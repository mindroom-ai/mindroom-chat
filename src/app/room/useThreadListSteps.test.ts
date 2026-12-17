import 'fake-indexeddb/auto';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  captureAllThreadsWriteLease,
  deleteRoomEventsFromCache,
  loadAllThreadsCheckpoint,
  saveAllThreadsFacts,
} from '../event-store/cache/eventRepository';
import { threadListNeighbor } from './useThreadListSteps';

const mx = createClient({ baseUrl: 'https://example.org', userId: '@me:example.org' });
const roomA = new Room('!a:example.org', mx, mx.getSafeUserId());
const roomB = new Room('!b:example.org', mx, mx.getSafeUserId());
const order = [
  { roomId: roomA.roomId, threadId: '$start' },
  { roomId: roomA.roomId, threadId: '$redacted' },
  { roomId: roomB.roomId, threadId: '$left' },
  { roomId: roomA.roomId, threadId: '$cached' },
  { roomId: roomA.roomId, threadId: '$offscreen' },
];

it('skips SDK and cache removals and unjoined rooms, not unloaded roots, and does not wrap', async () => {
  const sessionId = 'thread-list-test';
  roomA.updateMyMembership('join');
  roomB.updateMyMembership('leave');
  const redacted = new MatrixEvent({
    event_id: '$redacted',
    type: 'm.room.message',
    room_id: roomA.roomId,
    unsigned: {
      redacted_because: {
        event_id: '$delete',
        sender: '@me:example.org',
        origin_server_ts: 2,
        type: 'm.room.redaction',
        content: { redacts: '$redacted' },
        unsigned: {},
      },
    },
  });
  roomA.addKnownEvent(redacted);
  const cached = {
    id: '$cached',
    indexed: true,
    activity: 50,
    rootTs: 10,
    replyCount: 1,
    unread: true,
  };
  const saved = await saveAllThreadsFacts(
    captureAllThreadsWriteLease(sessionId, roomA.roomId),
    new Map([[cached.id, { next: cached }]])
  );
  expect(saved).toEqual(new Map());
  const loadFacts = async () => (await loadAllThreadsCheckpoint(sessionId, [roomA.roomId])).facts;
  expect((await loadFacts()).get(roomA.roomId)).toEqual([cached]);
  expect(roomA.findEventById(cached.id)).toBeUndefined();
  const rooms = vi
    .spyOn(mx, 'getRoom')
    .mockImplementation((id) => (id === roomA.roomId ? roomA : id === roomB.roomId ? roomB : null));
  expect(threadListNeighbor(mx, sessionId, order, 0, 1)).toBe(order[3]);
  await deleteRoomEventsFromCache(sessionId, roomA.roomId, ['$cached']);
  expect((await loadFacts()).has(roomA.roomId)).toBe(false);
  expect(threadListNeighbor(mx, sessionId, order, 0, 1)).toBe(order[4]);
  expect(threadListNeighbor(mx, sessionId, order, 4, -1)).toBe(order[0]);
  expect(threadListNeighbor(mx, sessionId, order, 0, -1)).toBeUndefined();
  expect(threadListNeighbor(mx, sessionId, order, 4, 1)).toBeUndefined();
  rooms.mockRestore();
});
