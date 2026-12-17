import { useCallback } from 'react';
import { useAtomCallback } from 'jotai/utils';
import { useNavigate } from 'react-router-dom';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { roomToUnreadAtom } from '../matrix/state/roomToUnread';
import { stepRoom, stepUnreadRoom } from '../shortcuts/roomSteps';
import { useShortcut } from '../shortcuts/useShortcut';

/**
 * Alt with the up or down arrow opens the room above or below the open one in the section's
 * list (with All threads above the first room, when present), and with Shift too the nearest
 * unread room that way.
 */
export const useRoomListShortcuts = (
  roomIds: readonly string[],
  selectedRoomId: string | undefined,
  pathOf: (roomId: string) => string,
  threadsPath?: string
): void => {
  const navigate = useNavigate();
  const sessionId = useActiveSession()?.sessionId;
  // Read when a key asks, so the list does not render again for every unread change.
  const readUnread = useAtomCallback(useCallback((get) => get(roomToUnreadAtom), []));
  const open = (roomId: string | undefined): boolean => {
    if (roomId === undefined) return false;
    void navigate(pathOf(roomId));
    return true;
  };
  const isUnread = (roomId: string) => readUnread().has(roomId);

  useShortcut('previousRoom', () => {
    if (threadsPath && selectedRoomId !== undefined && selectedRoomId === roomIds[0]) {
      // The first room may disappear from the list when the overview clears its selection.
      void navigate(threadsPath, {
        state: { roomShortcutReturnPath: pathOf(selectedRoomId), roomShortcutSessionId: sessionId },
      });
      return true;
    }
    return open(stepRoom(roomIds, selectedRoomId, -1));
  });
  useShortcut('nextRoom', () => open(stepRoom(roomIds, selectedRoomId, 1)));
  useShortcut('previousUnread', () => open(stepUnreadRoom(roomIds, selectedRoomId, -1, isUnread)));
  useShortcut('nextUnread', () => open(stepUnreadRoom(roomIds, selectedRoomId, 1, isUnread)));
};
