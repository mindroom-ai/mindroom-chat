// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { renderHook } from '@testing-library/react';
import { createClient, MatrixEvent, Room, type Thread } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  captureAllThreadsWriteLease,
  deleteRoomEventsFromCache,
  isAllThreadsEventRemoved,
  loadAllThreadsCheckpoint,
  saveAllThreadsFacts,
} from '../event-store/cache/eventRepository';
import { withThreadListOrder } from '../navigation/threadListOrder';
import { threadListNeighbor, useThreadListSteps } from './useThreadListSteps';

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

it('skips removed discussions and unjoined rooms, but keeps surviving replies and unloaded roots', async () => {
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

  const reply = new MatrixEvent({
    event_id: '$reply',
    room_id: roomA.roomId,
    sender: mx.getSafeUserId(),
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'Remaining reply',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$redacted' },
    },
  });
  reply.setThreadId('$redacted');
  const thread = { rootEvent: redacted, room: roomA, events: [reply], length: 1 } as Thread;
  const threads = vi
    .spyOn(roomA, 'getThread')
    .mockImplementation((id) => (id === '$redacted' ? thread : null));
  expect.soft(threadListNeighbor(mx, sessionId, order, 0, 1)).toBe(order[1]);
  await deleteRoomEventsFromCache(sessionId, roomA.roomId, ['$redacted']);
  expect(isAllThreadsEventRemoved(sessionId, roomA.roomId, '$redacted')).toBe(true);
  expect.soft(threadListNeighbor(mx, sessionId, order, 0, 1)).toBe(order[1]);
  threads.mockRestore();
  rooms.mockRestore();
});

it('blocks a cross-room direction without skipping it while a plugin panel is open', () => {
  roomA.updateMyMembership('join');
  roomB.updateMyMembership('leave');
  mx.store.storeRoom(roomA);
  mx.store.storeRoom(roomB);
  const { roomId } = roomA;
  const visit = withThreadListOrder(mx, undefined, [
    { roomId, threadId: '$previous' },
    { roomId, threadId: '$current' },
    { roomId: roomB.roomId, threadId: '$otherRoom' },
    { roomId, threadId: '$next' },
  ]);
  const navigate = vi.fn();
  const { result, rerender } = renderHook(
    ({ panelOpen }) =>
      useThreadListSteps(mx, 'panel-test', visit, roomId, '$current', navigate, panelOpen),
    { initialProps: { panelOpen: true } }
  );
  const next = result.current?.next;
  expect(next).toBeDefined();
  roomB.updateMyMembership('join');
  expect(next?.()).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  rerender({ panelOpen: true });
  expect(result.current?.next).toBeUndefined();
  expect(result.current?.previous?.()).toBe(true);
  expect(navigate.mock.lastCall?.slice(0, 2)).toEqual([roomId, '$previous']);
  rerender({ panelOpen: false });
  expect(result.current?.next?.()).toBe(true);
  expect(navigate.mock.lastCall?.slice(0, 2)).toEqual([roomB.roomId, '$otherRoom']);
});
