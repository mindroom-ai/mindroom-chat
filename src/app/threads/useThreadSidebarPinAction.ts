import { useMemo } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import {
  classifyThreadWorkflow,
  type ThreadWorkflowStatus,
} from '../event-store/threads/threadWorkflow';
import { activeThreadTriggerExpiryTimes } from '../event-store/threads/threadTriggerIndex';
import {
  overlayCrossRoomEntryWorkflow,
  overlayCrossRoomTriggers,
} from '../event-store/threads/threadWorkflowOverlay';
import { useIgnoredUsers } from '../matrix/hooks/useIgnoredUsers';
import { useAllRoomTriggers } from '../triggers/useClientTriggers';
import { navigationRoomsAtom } from '../matrix/state/archivedRooms';
import { mDirectAtom } from '../matrix/state/mDirectList';
import type { ThreadSidebarPinAction } from './ThreadActionsMenuContent';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from './cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from './cross-room/threadSidebarPreferences';
import { getThreadSignalsReader } from './cross-room/threadSignalsReader';
import { useRoomSignalsVersion } from './cross-room/useWaitingSignals';
import { useWorkflowDeadline } from './cross-room/useWorkflowDeadline';
import { useSnoozeNow } from './tags/useSnoozeNow';
import {
  isLiveThreadBucket,
  isLiveThreadCandidate,
  isLiveThreadRoom,
} from './page/liveThreadWorkflow';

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
  const ignoredUsers = useIgnoredUsers();
  const ignoredUserIds = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);
  // Menu triage may have changed before the cross-room index has caught up.
  const effective = !pinned &&
    indexed && {
      ...indexed,
      isResolved,
      snoozedUntilTs,
      threadRecord: {
        ...indexed.threadRecord,
        status: { ...indexed.threadRecord.status, isResolved, snoozedUntilTs },
      },
    };
  const eligible =
    !!effective &&
    isLiveThreadCandidate(
      effective,
      navigationRoomIds.includes(room.roomId) && isLiveThreadRoom(room, directRoomIds),
      ignoredUserIds,
      () => ignored
    );
  const roomIds = useMemo(() => (eligible ? [room.roomId] : []), [eligible, room.roomId]);
  const triggers = useAllRoomTriggers(eligible, roomIds);
  const rows = triggers.get(room.roomId) ?? [];
  const wakeNow = useSnoozeNow(
    eligible ? [snoozedUntilTs, ...activeThreadTriggerExpiryTimes(rows, room.roomId, rootId)] : []
  );
  const now = Math.max(Date.now(), wakeNow);
  const [projected] =
    eligible && effective ? overlayCrossRoomTriggers([effective], triggers, now) : [];
  let watchesWaiting = false;
  const projection =
    projected &&
    overlayCrossRoomEntryWorkflow(projected, {
      now,
      readSignals: (entry) => {
        watchesWaiting = true;
        return getThreadSignalsReader(room.client).read(room, entry, room.myUserId, now);
      },
    });
  const { refresh } = useRoomSignalsVersion(room.client, roomIds, { enabled: watchesWaiting });
  useWorkflowDeadline(refresh, projection?.waitsUntil);
  // A new pin revives Quiet. An existing pin stays removable even without Live eligibility.
  const offerPin =
    pinned ||
    (projection &&
      isLiveThreadBucket(classifyThreadWorkflow(projection.entry.threadRecord.status, now)));
  return offerPin
    ? { pinned, onToggle: () => updateSidebar({ type: 'TOGGLE_PIN', threadKey }) }
    : undefined;
}
