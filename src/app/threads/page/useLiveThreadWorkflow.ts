import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useMinuteClock } from '../../lib/hooks/useMinuteClock';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { navigationRoomsAtom } from '../../matrix/state/archivedRooms';
import { useIgnoredUsers } from '../../matrix/hooks/useIgnoredUsers';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { isThreadIgnoredIn } from '../../event-store/threads/threadIgnoreLookup';
import {
  collectWorkflowWakeTimes,
  overlayCrossRoomTriggers,
} from '../../event-store/threads/threadWorkflowOverlay';
import { effectiveIgnoredThreadsAtom } from '../../preferences/roamingIgnoredThreads';
import { useAllRoomTriggers } from '../../triggers/useClientTriggers';
import {
  crossRoomThreadIndexAtom,
  type CrossRoomThreadIndexSnapshot,
} from '../cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from '../cross-room/threadSidebarPreferences';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { useRoomSignalsVersion } from '../cross-room/useWaitingSignals';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { useSnoozeNow } from '../tags/useSnoozeNow';
import {
  isLiveThreadRoom,
  matchesSidebarThreadInvolvement,
  partitionLiveThreadWorkflow,
} from './liveThreadWorkflow';

type LiveThreadWorkflowOptions = { spaceId?: string; enabled?: boolean; watch?: boolean };

export function useLiveThreadWorkflow(
  spaceId?: string,
  options?: Omit<LiveThreadWorkflowOptions, 'spaceId'>
) {
  return useLiveThreadWorkflowFromSnapshot(useAtomValue(crossRoomThreadIndexAtom), {
    ...options,
    spaceId,
  });
}

export function useLiveThreadWorkflowFromSnapshot(
  index: CrossRoomThreadIndexSnapshot,
  { spaceId, enabled = true, watch = enabled }: LiveThreadWorkflowOptions
) {
  const mx = useMatrixClient();
  const userId = mx.getSafeUserId();
  const roomIds = useAtomValue(navigationRoomsAtom);
  const ignoredUsers = useIgnoredUsers();
  const ignored = useAtomValue(effectiveIgnoredThreadsAtom);
  const direct = useAtomValue(mDirectAtom);
  const parents = useAtomValue(roomToParentsAtom);
  const { involvedOnly, pinnedThreadKeys } = useAtomValue(makeThreadSidebarPreferencesAtom(userId));
  const pins = useMemo(() => new Set(pinnedThreadKeys), [pinnedThreadKeys]);
  const visibleRoomIds = useMemo(
    () => new Set(enabled ? roomIds.filter((id) => isLiveThreadRoom(mx.getRoom(id), direct)) : []),
    [direct, enabled, mx, roomIds]
  );
  const ignoredUserIds = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);
  const visible = useMemo(() => {
    if (!enabled) return [];
    return Array.from(index.entries.values()).filter((thread) => {
      const { roomId, threadRootId, threadRecord } = thread;
      return (
        !threadRecord.status.isResolved &&
        visibleRoomIds.has(roomId) &&
        !(thread.rootSenderId && ignoredUserIds.has(thread.rootSenderId)) &&
        (thread.cachedOwnRoot || matchesSidebarThreadInvolvement(thread, involvedOnly, pins)) &&
        !isThreadIgnoredIn(mx, ignored, roomId, threadRootId, threadRecord)
      );
    });
  }, [enabled, ignored, ignoredUserIds, index.entries, involvedOnly, mx, pins, visibleRoomIds]);
  // Status and activity updates frequently replace entries without changing which rooms to watch.
  const watchedRoomsKey = useMemo(
    () => [...new Set(visible.map(({ roomId }) => roomId))].sort().join('\0'),
    [visible]
  );
  const watchedRoomIds = useMemo(
    () => (watchedRoomsKey ? watchedRoomsKey.split('\0') : []),
    [watchedRoomsKey]
  );
  const triggers = useAllRoomTriggers(enabled && watch, watchedRoomIds);
  const minuteNow = useMinuteClock();
  const snoozeNow = useSnoozeNow(
    useMemo(() => collectWorkflowWakeTimes(visible, triggers), [visible, triggers])
  );
  const now = Math.max(minuteNow, snoozeNow);
  const { version, refresh } = useRoomSignalsVersion(mx, watchedRoomIds, {
    enabled: enabled && watch,
  });
  const { scoped, outsideNeedsYou, nextExpiryTs } = useMemo(() => {
    void version;
    const reader = getThreadSignalsReader(mx);
    const signalNow = Math.max(now, Date.now());
    let expiry: number | undefined;
    const result = partitionLiveThreadWorkflow(
      overlayCrossRoomTriggers(visible, triggers, now),
      parents,
      spaceId,
      pins,
      now,
      (entry) => {
        const room = mx.getRoom(entry.roomId);
        const signals = room ? reader.read(room, entry, userId, signalNow) : undefined;
        const waitsUntil = signals?.waitsUntil;
        if (waitsUntil !== undefined && waitsUntil > signalNow)
          expiry = Math.min(expiry ?? Infinity, waitsUntil);
        return signals;
      }
    );
    return { ...result, nextExpiryTs: expiry };
  }, [mx, now, parents, pins, spaceId, triggers, userId, version, visible]);
  useWorkflowDeadline(refresh, watch ? nextExpiryTs : undefined);
  return { scoped, outsideNeedsYou, pending: !index.bootstrapped };
}
