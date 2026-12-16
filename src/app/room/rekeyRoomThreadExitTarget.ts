import type { RoomThreadExitTarget } from '../routes/roomNavigateState';
import { getCrossRoomThreadIndexKey } from '../threads/cross-room/crossRoomThreadIndexKey';

export const rekeyRoomThreadExitTarget = (
  target: RoomThreadExitTarget,
  threadId: string
): RoomThreadExitTarget => ({
  ...target,
  threadId,
  // An inherited overview card may belong to a different thread or room.
  ...(target.overviewCard === getCrossRoomThreadIndexKey(target.roomId, target.threadId) && {
    overviewCard: getCrossRoomThreadIndexKey(target.roomId, threadId),
  }),
});
