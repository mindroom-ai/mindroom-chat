import { useEffect, useLayoutEffect, useMemo, useReducer } from 'react';
import { atom, useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useOptionalSyncEngine } from '../../event-store/engine';
import { getUnreadThreadReply } from '../../event-store/threads/roomThreadList';
import { useReceiptTargetRecovery } from '../../event-store/threads/useReceiptTargetRecovery';
import { isMainTimelineMessageUnread } from '../../matrix/mainTimelineRead';
import type { ThreadRecord } from '../../event-store/threads/types';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import type { Unread } from '../../matrix/types/room';
import { buildRoomThreadSignalsEntry } from '../cross-room/crossRoomThreadIndex';
import { noEntriesAtom, roomEntriesAtom } from '../cross-room/roomThreadEntries';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { getRoomThreadTagSnapshotMap } from '../tags/threadTagSnapshots';
import {
  buildCompactThreadSections,
  KEEP_EMPTY_NEEDS_YOU,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { useQuietClock, useQuietClockDeadline } from './useQuietClock';

type SectionSnapshot = ReturnType<typeof buildCompactThreadSections> & {
  receiptJobs: Array<readonly [Room, string, ReadonlySet<string>]>;
};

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
}: {
  room: Room;
  now: number | undefined;
  threadRootIds: string[];
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  pinnedRootIds: readonly string[];
  sectionOrder?: readonly CompactThreadSectionId[];
  keepEmptyNeedsYou?: boolean;
}): SectionSnapshot | undefined => {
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
  const engine = useOptionalSyncEngine();
  const { recovery, revision } = useReceiptTargetRecovery(running ? engine : undefined, room);
  const quietClock = useQuietClock(running);
  const quietNow = now === undefined ? undefined : Math.max(now, quietClock.now);

  const result = useMemo(() => {
    if (warmPeek) return warmPeek;
    if (now === undefined || quietNow === undefined) return undefined;
    // The client's shared signals cache, which Activity and the sidebar keep filled.
    const reader = getThreadSignalsReader(room.client);
    const tagSnapshots = room.getLiveTimeline?.() ? getRoomThreadTagSnapshotMap(room) : undefined;
    const receiptJobs: SectionSnapshot['receiptJobs'] = [];
    const lookup = { room, targets: new Map<string, MatrixEvent | null>() };
    const grouped = buildCompactThreadSections({
      ...(running &&
        engine && {
          deferUnread: (item: ThreadRecord, couldMove: boolean) => {
            if (!couldMove) return false;
            const thread = room.getThread(item.threadRootId);
            if (
              !thread ||
              (thread.rootEvent &&
                isMainTimelineMessageUnread(room, thread.rootEvent, room.myUserId))
            )
              return false;
            const missing = new Set<string>();
            if (
              !getUnreadThreadReply(thread, room.myUserId, lookup, undefined, missing) ||
              !recovery.pending(room, thread.id, missing)
            )
              return false;
            receiptJobs.push([room, thread.id, missing]);
            return true;
          },
        }),
      threadRootIds,
      recordMap: threadRecordMap,
      entryOf: (rootId) => entries.get(rootId),
      resolvedTsOf: (rootId) => tagSnapshots?.get(rootId)?.resolvedTs,
      signalsOf: (entry, item) => {
        const target =
          entry ??
          buildRoomThreadSignalsEntry(
            room,
            item.threadRootId,
            room.myUserId,
            item,
            tagSnapshots?.get(item.threadRootId)?.resolvedTs
          );
        return target ? reader.read(room, target, room.myUserId, quietNow) : undefined;
      },
      pinnedRootIds,
      now,
      quietNow,
      sectionOrder,
      keepEmpty: keepEmptyNeedsYou ? KEEP_EMPTY_NEEDS_YOU : undefined,
    });
    return { ...grouped, receiptJobs };
    // roomUnread and unreadVersion trigger the rebuild; the signals read the counts themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    engine,
    entries,
    recovery,
    revision,
    running,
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
  useEffect(() => {
    recovery.resolve(result?.receiptJobs);
  }, [recovery, result]);
  useLayoutEffect(() => {
    if (paused) return;
    if (result)
      warmSectionsByRoom.set(room, { threadRootIds, sectionOrder, keepEmptyNeedsYou, result });
    else warmSectionsByRoom.delete(room);
  }, [keepEmptyNeedsYou, paused, result, room, sectionOrder, threadRootIds]);

  useQuietClockDeadline(quietClock, running ? result?.nextQuietWakeTs : undefined);

  return result;
};
