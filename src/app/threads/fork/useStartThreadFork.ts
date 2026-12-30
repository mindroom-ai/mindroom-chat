import { useCallback } from 'react';
import type { Room } from 'matrix-js-sdk';
import { threadForkPath, type ThreadForkRef } from '../../event-store/threads/threadFork';
import { navigateToRoomThread } from '../../navigation/threadNavigation';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { currentHistoryLocation } from '../../routes/historyStack';
import {
  withRoomThreadExitTargetState,
  getRoomThreadExitTargetFromHistoryState,
} from '../../routes/roomNavigateState';

/**
 * Opens a fork draft at `ref` in `targetRoomId ?? room.roomId` (`threadForkPath`). Its back button
 * returns to where the fork was started.
 */
export const useStartThreadFork = (
  room: Room
): ((ref: ThreadForkRef, targetRoomId?: string) => void) => {
  const { navigatePath, roomPath } = useRoomNavigate();
  return useCallback(
    (ref: ThreadForkRef, targetRoomId?: string) => {
      const destRoomId = targetRoomId ?? room.roomId;
      navigateToRoomThread({
        roomId: destRoomId,
        threadId: ref.threadId,
        navigateRoomThreadDirect: (_roomId, _threadId, _eventId, opts) => {
          const exit =
            ref.kind === 'side' && getRoomThreadExitTargetFromHistoryState({ usr: opts?.state });
          navigatePath(
            threadForkPath(roomPath, destRoomId, { ...ref, roomId: ref.roomId ?? room.roomId }),
            exit
              ? {
                  ...opts,
                  state: withRoomThreadExitTargetState(opts?.state, {
                    ...exit,
                    returnToForkSource: true,
                  }),
                }
              : opts
          );
        },
        location: currentHistoryLocation(),
      });
    },
    [navigatePath, room.roomId, roomPath]
  );
};
