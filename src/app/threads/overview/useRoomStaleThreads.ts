import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { NotificationCountType, RoomEvent, type Room } from 'matrix-js-sdk';
import {
  classifyStaleThreads,
  DEFAULT_STALE_THREAD_DAYS,
  type StaleThreadCutoffDays,
} from '../../event-store/threads/staleThreads';
import type { ThreadRecord } from '../../event-store/threads/types';
import { noEntriesAtom, roomEntriesAtom } from '../cross-room/roomThreadEntries';
import { readThreadSignals } from '../cross-room/threadSignals';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { useRoomSignalsVersion, type RoomSignalProjection } from '../cross-room/useWaitingSignals';
import { useQuietClock, useQuietClockDeadline } from './useQuietClock';

export function useRoomStaleThreads({
  room,
  records,
  rootIndex,
  projected,
  pinnedEventIds,
  enabled,
  snoozeNow,
}: {
  room: Room;
  records: ReadonlyMap<string, ThreadRecord>;
  /** Compact also presents saved cards with no live root to check before resolving. */
  rootIndex?: ReadonlyMap<string, number>;
  projected?: RoomSignalProjection;
  pinnedEventIds: readonly string[];
  enabled: boolean;
  snoozeNow: number;
}) {
  const pinnedIds = useMemo(() => new Set(pinnedEventIds), [pinnedEventIds]);
  const index = enabled ? roomEntriesAtom(room.roomId) : noEntriesAtom;
  const entries = useAtomValue(index);
  const roomIds = useMemo(() => [room.roomId], [room.roomId]);
  const { version, refresh } = useRoomSignalsVersion(room.client, roomIds, { enabled });
  useEffect(() => {
    if (!enabled) return undefined;
    // Changes in different threads can cancel out in the room's aggregate count.
    room.on(RoomEvent.UnreadNotifications, refresh);
    return () => {
      room.removeListener(RoomEvent.UnreadNotifications, refresh);
    };
  }, [enabled, room, refresh]);
  const store = useStore();
  const clock = useQuietClock(enabled);
  const now = Math.max(snoozeNow, clock.now);
  const { setClock } = clock;
  const refreshNow = useCallback(() => setClock({ enabled, now: Date.now() }), [enabled, setClock]);
  const classifyForDays = useCallback(
    (cutoffDays: StaleThreadCutoffDays, scopeIds?: ReadonlySet<string>) => {
      // Rebuild on signal and unread changes even when the record and entry maps did not change.
      void entries;
      void version;
      if (!enabled) return classifyStaleThreads({ records: [], pinnedIds, now, cutoffDays });
      const { myUserId } = room;
      const reader = getThreadSignalsReader(room.client);
      const liveEntries = store.get(index);
      const ids = scopeIds ?? rootIndex?.keys();
      const scopedRecords = ids
        ? [...ids].flatMap((id) => (rootIndex && !rootIndex.has(id) ? [] : (records.get(id) ?? [])))
        : records.values();
      return classifyStaleThreads({
        records: scopedRecords,
        pinnedIds,
        now,
        cutoffDays,
        hasUnreadNotifications: (id) =>
          (room.getThreadUnreadNotificationCount?.(id, NotificationCountType.Total) ?? 0) > 0,
        signalsOf: (id) => {
          if (!myUserId) return undefined;
          const entry = projected?.entries.get(id) ?? liveEntries.get(id);
          // Bootstrap and bounded index eviction do not make an old thread safe to resolve.
          return entry
            ? reader.read(room, entry, myUserId, now, projected?.roots?.get(entry.key))
            : readThreadSignals(room, id, myUserId, now);
        },
      });
    },
    [enabled, entries, index, now, pinnedIds, projected, records, rootIndex, room, store, version]
  );
  const classification = useMemo(
    () => (enabled ? classifyForDays(DEFAULT_STALE_THREAD_DAYS) : undefined),
    [classifyForDays, enabled]
  );
  useQuietClockDeadline(clock, classification?.nextWakeTs);
  const nextIds = classification?.eligibleIds;
  const previous = useRef<ReadonlySet<string>>(undefined);
  const lastIds = previous.current;
  const eligibleIds =
    lastIds && nextIds?.size === lastIds.size && [...nextIds].every((id) => lastIds.has(id))
      ? lastIds
      : nextIds;
  useLayoutEffect(() => {
    previous.current = eligibleIds;
  }, [eligibleIds]);
  return { eligibleIds, cutoffTs: classification?.cutoffTs, classifyForDays, now, refreshNow };
}
