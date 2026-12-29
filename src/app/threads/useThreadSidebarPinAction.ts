import { useMemo } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import {
  classifyThreadWorkflow,
  isRestingLater,
  type ThreadWorkflowStatus,
} from '../event-store/threads/threadWorkflow';
import {
  activeThreadTriggerExpiryTimes,
  getActiveThreadTriggers,
} from '../event-store/threads/threadTriggerIndex';
import { useRoomTriggers } from '../triggers/useRoomTriggers';
import { navigationRoomsAtom } from '../matrix/state/archivedRooms';
import { mDirectAtom } from '../matrix/state/mDirectList';
import type { ThreadSidebarPinAction } from './ThreadActionsMenuContent';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from './cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from './cross-room/threadSidebarPreferences';
import { useWaitingThreadIds } from './cross-room/useWaitingSignals';
import { useSnoozeNow } from './tags/useSnoozeNow';
import { isLiveThreadBucket, isLiveThreadRoom } from './page/liveThreadWorkflow';

type EffectiveTriage = Pick<ThreadWorkflowStatus, 'isResolved' | 'snoozedUntilTs'> & {
  ignored: boolean;
};

/** Personal Live pinning does not require room pin permissions. */
export function useThreadSidebarPinAction(
  room: Room,
  rootId: string,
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
  const { triggers } = useRoomTriggers(room);
  const wakeNow = useSnoozeNow([
    snoozedUntilTs,
    ...activeThreadTriggerExpiryTimes(triggers, room.roomId, rootId),
  ]);
  const now = Math.max(Date.now(), wakeNow);
  // Use the same underlying indexed workflow as Live, with current menu tags and room triggers.
  const status = indexed && {
    ...indexed.threadRecord.status,
    isResolved,
    snoozedUntilTs,
    activeTriggerCount: getActiveThreadTriggers(triggers, room.roomId, rootId, now).length,
    hasWaitingSignal: undefined,
  };
  const needsSignals = !!status && isRestingLater(status, now);
  const candidates = useMemo(() => (needsSignals ? [rootId] : []), [needsSignals, rootId]);
  const waiting = useWaitingThreadIds(room, room.client, room.myUserId, candidates);
  // Pinning revives Quiet, and an old pin remains removable even when the thread leaves Live.
  const offerPin =
    pinned ||
    (!ignored &&
      status &&
      navigationRoomIds.includes(room.roomId) &&
      isLiveThreadRoom(room, directRoomIds) &&
      isLiveThreadBucket(
        classifyThreadWorkflow({ ...status, hasWaitingSignal: waiting.has(rootId) }, now)
      ));
  return offerPin
    ? { pinned, onToggle: () => updateSidebar({ type: 'TOGGLE_PIN', threadKey }) }
    : undefined;
}
