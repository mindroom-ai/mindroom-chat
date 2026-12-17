import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { threadListNeighbor, threadListOrderAt, withThreadListOrder } from './threadListOrder';

const mx = createClient({ baseUrl: 'https://example.org', userId: '@me:example.org' });
const roomA = new Room('!a:example.org', mx, mx.getSafeUserId());
const roomB = new Room('!b:example.org', mx, mx.getSafeUserId());
const order = [
  { roomId: roomA.roomId, threadId: '$start' },
  { roomId: roomA.roomId, threadId: '$redacted' },
  { roomId: roomB.roomId, threadId: '$left' },
  { roomId: roomA.roomId, threadId: '$offscreen' },
];

it('keeps IDs out of router state and only reads the latest order for this client', () => {
  const state = withThreadListOrder(mx, { otherState: true }, order);
  expect(state).toEqual({ otherState: true, threadListVisit: expect.any(String) });
  expect(threadListOrderAt(mx, state)).toBe(order);
  expect(threadListOrderAt(mx, undefined)).toBeUndefined();
  const other = createClient({ baseUrl: 'https://example.org', userId: '@other:example.org' });
  expect(threadListOrderAt(other, state)).toBeUndefined();
  const next = withThreadListOrder(mx, undefined, order.slice(1));
  expect(threadListOrderAt(mx, state)).toBeUndefined();
  expect(threadListOrderAt(mx, next)).toEqual(order.slice(1));
});

it('skips known redactions and unjoined rooms, not unloaded roots, and does not wrap', () => {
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
  const rooms = vi
    .spyOn(mx, 'getRoom')
    .mockImplementation((id) => (id === roomA.roomId ? roomA : id === roomB.roomId ? roomB : null));
  expect(threadListNeighbor(mx, order, 0, 1)).toBe(order[3]);
  expect(threadListNeighbor(mx, order, 3, -1)).toBe(order[0]);
  expect(threadListNeighbor(mx, order, 0, -1)).toBeUndefined();
  expect(threadListNeighbor(mx, order, 3, 1)).toBeUndefined();
  rooms.mockRestore();
});
