import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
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
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import type { Unread } from '../../matrix/types/room';
import { noEntriesAtom, roomEntriesAtom } from '../cross-room/roomThreadEntries';
import { readThreadSignals } from '../cross-room/threadSignals';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { useRoomSignalsVersion } from '../cross-room/useWaitingSignals';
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
  const roomIds = useMemo(() => [room.roomId], [room.roomId]);
  const { version } = useRoomSignalsVersion(room.client, roomIds, { enabled });
  const store = useStore();
  const now = Math.max(snoozeNow, useTimeBandNow(enabled));
  const classifyForDays = useCallback(
    (cutoffDays: StaleThreadCutoffDays, scopeIds?: ReadonlySet<string>, at = now) => {
      // Rebuild on signal and unread changes even when the record and entry maps did not change.
      void entries;
      void version;
      void unread;
      if (!enabled) return classifyStaleThreads({ records: [], pinnedIds, now: at, cutoffDays });
      const { myUserId } = room;
      const reader = getThreadSignalsReader(room.client);
      const liveEntries = store.get(entriesAtom);
      const scopedRecords = scopeIds
        ? [...scopeIds].flatMap((id) => records.get(id) ?? [])
        : records.values();
      return classifyStaleThreads({
        records: scopedRecords,
        pinnedIds,
        now: at,
        cutoffDays,
        signalsOf: (id) => {
          if (!myUserId) return undefined;
          const entry = liveEntries.get(id);
          if (entry) return reader.read(room, entry, myUserId, at);
          // Bootstrap and bounded index eviction do not make an old thread safe to resolve.
          const signals = readThreadSignals(room, id, myUserId, at);
          if (records.get(id)?.presentation.participantIds.includes(myUserId)) return signals;
          const { pendingQuestion: _theirs, ...others } = signals;
          return others;
        },
      });
    },
    [enabled, entries, entriesAtom, now, pinnedIds, records, room, store, unread, version]
  );
  const classification = useMemo(
    () => (enabled ? classifyForDays(DEFAULT_STALE_THREAD_DAYS) : undefined),
    [classifyForDays, enabled]
  );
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
  return { eligibleIds, cutoffTs: classification?.cutoffTs, classifyForDays, now };
}
