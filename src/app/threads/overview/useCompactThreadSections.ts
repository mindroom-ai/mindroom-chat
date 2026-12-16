import { useEffect, useLayoutEffect, useMemo, useReducer } from 'react';
import { atom, useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { RoomEvent, type Room } from 'matrix-js-sdk';
import { threadRecordBeforeResolve } from '../../event-store/threads/threadRecordOverview';
import { overlayCrossRoomEntryWorkflow } from '../../event-store/threads/threadWorkflowOverlay';
import type { ThreadRecord } from '../../event-store/threads/types';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import type { Unread } from '../../matrix/types/room';
import { buildRoomThreadSignalsEntry } from '../cross-room/crossRoomThreadIndex';
import { noEntriesAtom, roomEntriesAtom } from '../cross-room/roomThreadEntries';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { pendingResolveOrderTs } from '../tags/threadTagPending';
import { getRoomThreadTagSnapshotMap } from '../tags/threadTagSnapshots';
import {
  buildCompactThreadSections,
  KEEP_EMPTY_NEEDS_YOU,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { useQuietClock, useQuietClockDeadline } from './useQuietClock';

type SectionSnapshot = ReturnType<typeof buildCompactThreadSections>;

// Like the warm thread index, this survives the overview unmounting under a filling thread.
const warmSectionsByRoom = new WeakMap<
  Room,
  {
    threadRootIds: string[];
    sectionOrder: readonly CompactThreadSectionId[] | undefined;
    keepEmptyNeedsYou: boolean;
    result: SectionSnapshot;
  }
>();

const noUnreadAtom = atom<Unread | undefined>(() => undefined);

const sameUnread = (left: Unread | undefined, right: Unread | undefined): boolean =>
  left === right ||
  (!!left && !!right && left.total === right.total && left.highlight === right.highlight);

/**
 * The Compact room's listed cards in sections (`buildCompactThreadSections`) while `now` is set,
 * else undefined. `now` is the snooze clock the list was filtered at (`useThreadIndex`), so a
 * thread the selected tab admits when its snooze ends is classified as the tab did; Quiet uses a
 * separate wall-clock timer so read, inactive threads fold automatically without shifting snooze
 * parity.
 */
export const useCompactThreadSections = ({
  room,
  now,
  threadRootIds,
  threadRecordMap,
  pinnedRootIds,
  sectionOrder,
  keepEmptyNeedsYou = true,
  orderBeforeResolve,
}: {
  room: Room;
  now: number | undefined;
  threadRootIds: string[];
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  pinnedRootIds: readonly string[];
  sectionOrder?: readonly CompactThreadSectionId[];
  keepEmptyNeedsYou?: boolean;
  orderBeforeResolve?: { id: string; itemIds: string[] };
}): (SectionSnapshot & { beforeResolve?: SectionSnapshot }) | undefined => {
  const enabled = now !== undefined;
  const paused = usePanePaused();
  const warm = paused && enabled ? warmSectionsByRoom.get(room) : undefined;
  const warmPeek =
    warm &&
    warm.threadRootIds === threadRootIds &&
    warm.sectionOrder === sectionOrder &&
    warm.keepEmptyNeedsYou === keepEmptyNeedsYou
      ? warm.result
      : undefined;
  const entries = useAtomValue(
    useMemo(() => (enabled ? roomEntriesAtom(room.roomId) : noEntriesAtom), [enabled, room.roomId])
  );
  // Optimistic receipt updates can change the room aggregate before the SDK's counts change.
  const roomUnread = useAtomValue(
    useMemo(
      () =>
        enabled
          ? selectAtom(roomToUnreadAtom, (unreads) => unreads.get(room.roomId), sameUnread)
          : noUnreadAtom,
      [enabled, room.roomId]
    )
  );
  const [unreadVersion, refreshUnread] = useReducer((version: number) => version + 1, 0);
  useEffect(() => {
    if (!enabled) return undefined;
    // An ignored thread's counts can change without affecting the room aggregate or the index.
    room.on?.(RoomEvent.UnreadNotifications, refreshUnread);
    return () => {
      room.removeListener?.(RoomEvent.UnreadNotifications, refreshUnread);
    };
  }, [enabled, room]);
  const running = enabled && !paused;
  const quietClock = useQuietClock(running);
  const quietNow = now === undefined ? undefined : Math.max(now, quietClock.now);

  const departureId = orderBeforeResolve?.id;
  const departureOrder = orderBeforeResolve?.itemIds;
  const { live, beforeResolve } = useMemo(() => {
    if (warmPeek) return { live: warmPeek };
    if (now === undefined || quietNow === undefined) return {};
    // The client's shared signals cache, which Activity and the sidebar keep filled.
    const reader = getThreadSignalsReader(room.client);
    const tagSnapshots = room.getLiveTimeline?.() ? getRoomThreadTagSnapshotMap(room) : undefined;
    const resolvedTs = (id: string) => tagSnapshots?.get(id)?.resolvedTs;
    const read = (item: ThreadRecord, beforeResolve = false) => {
      const id = item.threadRootId;
      const target =
        entries.get(id) ??
        buildRoomThreadSignalsEntry(room, id, room.myUserId, item, resolvedTs(id));
      if (!target) return undefined;
      // Treat the source as unresolved without changing the shared signal cache.
      return beforeResolve
        ? reader.read(room, { ...target, isResolved: false }, room.myUserId, quietNow, {})
        : reader.read(room, target, room.myUserId, quietNow);
    };
    const build = (ids: string[], recordOverride?: ThreadRecord) =>
      buildCompactThreadSections({
        threadRootIds: ids,
        recordMap: threadRecordMap,
        recordOverride,
        entryOf: (rootId) => entries.get(rootId),
        resolvedTsOf: (rootId) => resolvedTs(rootId) ?? pendingResolveOrderTs(room, rootId),
        signalsOf: (_entry, item) => read(item, item === recordOverride),
        pinnedRootIds,
        now,
        quietNow,
        sectionOrder,
        keepEmpty: keepEmptyNeedsYou ? KEEP_EMPTY_NEEDS_YOU : undefined,
      });
    const live = build(threadRootIds);
    const record = departureId && threadRecordBeforeResolve(threadRecordMap.get(departureId));
    if (!record || !departureOrder) return { live };
    const { entry } = overlayCrossRoomEntryWorkflow(
      { threadRecord: record },
      {
        now,
        readSignals: ({ threadRecord }) => read(threadRecord, true),
      }
    );
    return { live, beforeResolve: build(departureOrder, entry.threadRecord) };
    // roomUnread and unreadVersion trigger the rebuild; the signals read the counts themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    entries,
    departureId,
    departureOrder,
    keepEmptyNeedsYou,
    now,
    pinnedRootIds,
    quietNow,
    room,
    roomUnread,
    sectionOrder,
    threadRecordMap,
    threadRootIds,
    unreadVersion,
    warmPeek,
  ]);
  useLayoutEffect(() => {
    if (paused) return;
    if (live)
      warmSectionsByRoom.set(room, {
        threadRootIds,
        sectionOrder,
        keepEmptyNeedsYou,
        result: live,
      });
    else warmSectionsByRoom.delete(room);
  }, [keepEmptyNeedsYou, live, paused, room, sectionOrder, threadRootIds]);

  useQuietClockDeadline(quietClock, running ? live?.nextQuietWakeTs : undefined);

  return live && (beforeResolve ? { ...live, beforeResolve } : live);
};
