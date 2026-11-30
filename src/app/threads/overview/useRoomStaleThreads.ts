import { useCallback, useEffect, useMemo } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { selectAtom } from 'jotai/utils';
import type { Room } from 'matrix-js-sdk';
import {
  classifyStaleThreads,
  DEFAULT_STALE_THREAD_DAYS,
  type StaleThreadCutoffDays,
} from '../../event-store/threads/staleThreads';
import type { ThreadRecord } from '../../event-store/threads/types';
import { usePinnedEventIds } from '../../event-store/threads/useThreadPinning';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import type { Unread } from '../../matrix/types/room';
import { noEntriesAtom, roomEntriesAtom } from '../cross-room/roomThreadEntries';
import { getThreadSignalsReader, subscribeRoomSignals } from '../cross-room/threadSignalsReader';
import { useTimeBandNow } from './compactTimeBands';

const noUnreadAtom = atom<Unread | undefined>(() => undefined);
const sameUnread = (left: Unread | undefined, right: Unread | undefined) =>
  left === right ||
  (!!left && !!right && left.total === right.total && left.highlight === right.highlight);

export function useRoomStaleThreads({
  room,
  records,
  enabled,
  snoozeNow,
}: {
  room: Room;
  records: ReadonlyMap<string, ThreadRecord>;
  enabled: boolean;
  snoozeNow: number;
}) {
  const pinList = usePinnedEventIds(room, enabled);
  const pinnedIds = useMemo(() => new Set(pinList), [pinList]);
  const entriesAtom = useMemo(
    () => (enabled ? roomEntriesAtom(room.roomId) : noEntriesAtom),
    [enabled, room.roomId]
  );
  const entries = useAtomValue(entriesAtom);
  const unread = useAtomValue(
    useMemo(
      () =>
        enabled
          ? selectAtom(roomToUnreadAtom, (unreads) => unreads.get(room.roomId), sameUnread)
          : noUnreadAtom,
      [enabled, room.roomId]
    )
  );
  const [signalsVersion, refreshSignals] = useForceUpdate();
  useEffect(
    () => (enabled ? subscribeRoomSignals(room.client, room.roomId, refreshSignals) : undefined),
    [enabled, refreshSignals, room]
  );
  const store = useStore();
  const now = Math.max(snoozeNow, useTimeBandNow(enabled));
  const classifyForDays = useCallback(
    (cutoffDays: StaleThreadCutoffDays) => {
      // Rebuild on signal and unread changes even when the record and entry maps did not change.
      void entries;
      void signalsVersion;
      void unread;
      if (!enabled) return classifyStaleThreads({ records: [], pinnedIds, now, cutoffDays });
      const reader = getThreadSignalsReader(room.client);
      const liveEntries = store.get(entriesAtom);
      return classifyStaleThreads({
        records: records.values(),
        pinnedIds,
        now,
        cutoffDays,
        signalsOf: (id) => {
          const entry = liveEntries.get(id);
          return entry && reader.read(room, entry, room.myUserId, now);
        },
      });
    },
    [enabled, entries, entriesAtom, now, pinnedIds, records, room, signalsVersion, store, unread]
  );
  const classification = useMemo(
    () => (enabled ? classifyForDays(DEFAULT_STALE_THREAD_DAYS) : undefined),
    [classifyForDays, enabled]
  );
  return { classification, classifyForDays, pinnedIds, now };
}
