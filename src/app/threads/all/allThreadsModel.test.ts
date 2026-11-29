import { expect, it } from 'vitest';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { makeSpaceThreadEntry } from './allThreads.test.shared';
import { filterAndSortMultiRoomThreads, resolveComposerTargetRoom } from './allThreadsModel';

it('keeps catalog counts for the picker but returns no cards or scoped counts when no rooms survive', () => {
  const entry = makeSpaceThreadEntry({ roomId: '!sample', threadRootId: '$sample' });
  const result = filterAndSortMultiRoomThreads({
    entries: [entry],
    roomsById: new Map([[entry.roomId, { name: 'Sample' }]]),
    allowedRoomIds: new Set(),
    filterState: { ...createDefaultThreadFilterState(), scope: { include: ['room:!gone'] } },
    simpleMode: true,
    snoozeNow: 0,
    hasMindroomAgents: false,
  });
  expect(result.roomCounts.get(entry.roomId)).toBe(1);
  expect(result.scopedTotalCount).toBe(0);
  expect(result.orderedKeys).toEqual([]);
  expect(result.effectiveFilterState.scope).toEqual({ include: ['room:!gone'] });
});

it('never picks an out-of-scope room when no allowed room is sendable or when a draft is parked', () => {
  const activeRoomIds = ['!active'];
  const currentTargetRoomId = '!excluded';
  expect(
    resolveComposerTargetRoom({
      activeRoomIds,
      sendableRoomIds: [currentTargetRoomId],
      hasDraft: false,
    })
  ).toEqual({ targetRoomId: undefined, destinationRoomIds: [] });
  const options = {
    activeRoomIds,
    currentTargetRoomId,
    sendableRoomIds: [currentTargetRoomId, '!active'],
  };
  expect(resolveComposerTargetRoom({ ...options, hasDraft: true })).toEqual({
    targetRoomId: undefined,
    destinationRoomIds: activeRoomIds,
  });
  expect(resolveComposerTargetRoom({ ...options, hasDraft: false })).toEqual({
    targetRoomId: '!active',
    destinationRoomIds: activeRoomIds,
  });
});
