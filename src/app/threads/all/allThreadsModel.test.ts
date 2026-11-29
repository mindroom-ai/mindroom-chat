import { expect, it } from 'vitest';
import { resolveComposerTargetRoom } from './allThreadsModel';

it('never picks an out-of-scope room when the active set has no sendable room', () => {
  expect(
    resolveComposerTargetRoom({
      activeRoomIds: ['!read-only'],
      sendableRoomIds: ['!excluded'],
      hasDraft: false,
    })
  ).toEqual({ targetRoomId: undefined, destinationRoomIds: [] });
});
