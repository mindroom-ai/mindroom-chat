import { useAtom, useAtomValue } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import {
  classifyThreadWorkflow,
  type ThreadWorkflowStatus,
} from '../event-store/threads/threadWorkflow';
import { navigationRoomsAtom } from '../matrix/state/archivedRooms';
import { mDirectAtom } from '../matrix/state/mDirectList';
import type { ThreadSidebarPinAction } from './ThreadActionsMenuContent';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from './cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from './cross-room/threadSidebarPreferences';
import { isLiveThreadBucket, isLiveThreadRoom } from './page/liveThreadWorkflow';

type EffectiveTriage = Pick<ThreadWorkflowStatus, 'isResolved' | 'snoozedUntilTs'> & {
  ignored: boolean;
};

/** Personal Live pinning does not require room pin permissions. */
export function useThreadSidebarPinAction(
  room: Room,
  rootId: string,
  displayedStatus: ThreadWorkflowStatus | undefined,
  { isResolved, snoozedUntilTs, ignored }: EffectiveTriage
): ThreadSidebarPinAction | undefined {
  const [{ pinnedThreadKeys }, updateSidebar] = useAtom(
    makeThreadSidebarPreferencesAtom(room.myUserId)
  );
  const threadKey = getCrossRoomThreadIndexKey(room.roomId, rootId);
  const directRoomIds = useAtomValue(mDirectAtom);
  const navigationRoomIds = useAtomValue(navigationRoomsAtom);
  const indexed = useAtomValue(crossRoomThreadIndexAtom).entries.get(threadKey);
  const pinned = pinnedThreadKeys.includes(threadKey);
  const status = displayedStatus ?? indexed?.threadRecord.status;
  // Preserve displayed triggers and waiting signals, but the menu can outlive the row's tags.
  // Pinning revives Quiet, and an old pin remains removable even when the thread leaves Live.
  const offerPin =
    pinned ||
    (!ignored &&
      indexed &&
      status &&
      navigationRoomIds.includes(room.roomId) &&
      isLiveThreadRoom(room, directRoomIds) &&
      isLiveThreadBucket(
        classifyThreadWorkflow({ ...status, isResolved, snoozedUntilTs }, Date.now())
      ));
  return offerPin
    ? { pinned, onToggle: () => updateSidebar({ type: 'TOGGLE_PIN', threadKey }) }
    : undefined;
}
