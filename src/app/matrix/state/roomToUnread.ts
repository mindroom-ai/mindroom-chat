/**
 * Unread state per room, and per Space the sum over the rooms it contains (at any depth).
 * A room is listed while it has notification counts or an unread message by someone else in
 * its main timeline (shown as a dot without a count, unless the room is muted); thread activity
 * alone does not list it. Ignored threads and main-timeline messages the client takes as read or
 * hides from the thread list do not contribute (`getSuppressedMainUnreadCounts`).
 */
import { useEffect } from 'react';
import { atom, type WritableAtom, useSetAtom, useStore } from 'jotai';
import {
  ClientEvent,
  EventType,
  KnownMembership,
  type MatrixClient,
  type MatrixEvent,
  NotificationCountType,
  type Room,
  RoomEvent,
  type RoomEventHandlerMap,
  type Thread,
  ThreadEvent,
} from 'matrix-js-sdk';
import { MAIN_ROOM_TIMELINE } from 'matrix-js-sdk/lib/@types/read_receipts';
import type { RoomToUnread, Unread, UnreadInfo } from '../types/room';
import { subscribeAgentTrust } from '../protocol/agentTrustStore';
import { onReceiptProofHydrated } from '../receiptReadTs';
import {
  getSuppressedMainUnreadCounts,
  getUnreadInfo,
  reactionOrEditEvent,
  roomHaveUnread,
} from '../room';
import { isSeenThreadRoot, onSeenThreadRootsChange } from '../seenThreadRoots';
import {
  effectiveIgnoredThreadsAtom,
  type IgnoredThreadEntry,
} from '../../preferences/roamingIgnoredThreads';
import { isRecord } from '../../lib/isRecord';
import { chatRoomParentsAtom, roomToParentsAtom } from './roomToParents';
import { matchesEnum } from '../../lib/matchesEnum';
import { getAncestorSpaceIds } from './spaceAncestors';
import { isRoomMuted } from '../hooks/useRoomsNotificationPreferences';

type RoomToUnreadAction =
  | { type: 'RESET'; unreadInfos: UnreadInfo[] }
  | { type: 'PUT'; unreadInfo: UnreadInfo }
  | { type: 'DELETE'; roomId: string };

type RoomToUnreadAtom = WritableAtom<RoomToUnread, [RoomToUnreadAction], void>;

type RoomUnread = Pick<Unread, 'total' | 'highlight'>;

const roomUnreadsAtom = atom<Map<string, RoomUnread>>(new Map());

/** Room unread entries plus one aggregate per Space, whose `from` lists the rooms counted. */
export const roomToUnreadAtom: RoomToUnreadAtom = atom<RoomToUnread, [RoomToUnreadAction], void>(
  (get) => {
    const roomUnreads = get(roomUnreadsAtom);
    const roomToParents = get(roomToParentsAtom);
    const chatRooms = get(chatRoomParentsAtom);
    const result: RoomToUnread = new Map(roomUnreads);
    const spaces = new Map<string, Required<Unread>>();

    roomUnreads.forEach((unread, roomId) => {
      getAncestorSpaceIds(roomToParents, roomId)
        // The chat rooms a sub-room sits under keep their own counts; only Spaces sum them up.
        .filter((id) => !chatRooms.has(id))
        .forEach((spaceId) => {
          const space = spaces.get(spaceId) ?? { total: 0, highlight: 0, from: new Set<string>() };
          space.total += unread.total;
          space.highlight += unread.highlight;
          space.from.add(roomId);
          spaces.set(spaceId, space);
        });
    });
    spaces.forEach((space, spaceId) => result.set(spaceId, space));
    return result;
  },
  (get, set, action) => {
    const current = get(roomUnreadsAtom);
    if (action.type === 'RESET') {
      set(
        roomUnreadsAtom,
        new Map(
          action.unreadInfos.map(({ roomId, total, highlight }) => [roomId, { total, highlight }])
        )
      );
      return;
    }
    if (action.type === 'PUT') {
      const { roomId, total, highlight } = action.unreadInfo;
      const existing = current.get(roomId);
      if (existing && existing.total === total && existing.highlight === highlight) return;
      const next = new Map(current);
      next.set(roomId, { total, highlight });
      set(roomUnreadsAtom, next);
      return;
    }
    if (!current.has(action.roomId)) return;
    const next = new Map(current);
    next.delete(action.roomId);
    set(roomUnreadsAtom, next);
  }
);

const isUnreadTracked = (room: Room): boolean =>
  matchesEnum(room.getMyMembership(), KnownMembership.Join) && !room.isSpaceRoom();

/** A read receipt of the user: for one thread (`threadId`, `main` for the room) or unthreaded. */
type OwnReadReceipt = {
  threadId?: string;
  unthreaded: boolean;
};

const ignoredRootIdSet = (
  roomIgnored?: Readonly<Record<string, IgnoredThreadEntry>>
): ReadonlySet<string> | undefined => {
  const ids = roomIgnored && Object.keys(roomIgnored);
  return ids?.length ? new Set(ids) : undefined;
};

/** Subtract each excluded thread once, then reconcile or clear the main timeline's counts. */
export const computeUnreadInfo = (
  room: Room,
  receipts: OwnReadReceipt[],
  ignoredRootIds?: ReadonlySet<string>,
  mx?: MatrixClient
): UnreadInfo => {
  if (receipts.some((receipt) => receipt.unthreaded)) {
    return { roomId: room.roomId, highlight: 0, total: 0 };
  }

  let { total, highlight } = getUnreadInfo(room);
  const excludedThreadIds = new Set(ignoredRootIds);
  for (const { threadId } of receipts) {
    if (threadId && threadId !== MAIN_ROOM_TIMELINE) excludedThreadIds.add(threadId);
  }
  for (const threadId of excludedThreadIds) {
    total -= room.getThreadUnreadNotificationCount?.(threadId, NotificationCountType.Total) ?? 0;
    highlight -=
      room.getThreadUnreadNotificationCount?.(threadId, NotificationCountType.Highlight) ?? 0;
  }
  if (receipts.some(({ threadId }) => threadId === MAIN_ROOM_TIMELINE)) {
    total -= room.getRoomUnreadNotificationCount?.(NotificationCountType.Total) ?? 0;
    highlight -= room.getRoomUnreadNotificationCount?.(NotificationCountType.Highlight) ?? 0;
  } else if (mx) {
    const suppressed = getSuppressedMainUnreadCounts(mx, room, ignoredRootIds);
    total -= suppressed.total;
    highlight -= suppressed.highlight;
  }

  return { roomId: room.roomId, total: Math.max(0, total), highlight: Math.max(0, highlight) };
};

const toUnreadAction = (
  mx: MatrixClient,
  room: Room,
  receipts: OwnReadReceipt[],
  ignoredRootIds?: ReadonlySet<string>
): RoomToUnreadAction => {
  if (!isUnreadTracked(room)) return { type: 'DELETE', roomId: room.roomId };
  const unreadInfo = computeUnreadInfo(room, receipts, ignoredRootIds, mx);
  if (unreadInfo.total > 0 || unreadInfo.highlight > 0) return { type: 'PUT', unreadInfo };
  // A muted room pulls no attention: only its counts, which a mute keeps at zero, would show.
  if (!isRoomMuted(mx.pushRules, room.roomId) && roomHaveUnread(mx, room, ignoredRootIds)) {
    return { type: 'PUT', unreadInfo };
  }
  return { type: 'DELETE', roomId: room.roomId };
};

/** The unread entry a room should have now. */
export const getRoomUnreadAction = (
  mx: MatrixClient,
  room: Room,
  ignoredRootIds?: ReadonlySet<string>
): RoomToUnreadAction => toUnreadAction(mx, room, [], ignoredRootIds);

/** Undefined except during a send; true only if that receipt reaches the end of its context. */
let sendingOwnReceipt: boolean | undefined;
export const isSendingReceipt = () => sendingOwnReceipt !== undefined;

/**
 * The SDK adds a send's local echo while `send` runs, and that echo lowers the counts
 * (`computeUnreadInfo`): it is ahead of the server. The user's other receipts are
 * not. One from a sync comes after that sync's counts, which already include it, and the SDK
 * also makes up a receipt for each message of the user's that it loads, though messages after it
 * may still be unread.
 */
export const sendOwnReceipt = <T>(send: () => T, reachesTail = true): T => {
  sendingOwnReceipt = reachesTail;
  try {
    return send();
  } finally {
    sendingOwnReceipt = undefined;
  }
};

const READ_RECEIPT_TYPES = new Set(['m.read', 'm.read.private']);

/** The user's own read receipts in an `m.receipt` event. */
const getOwnReadReceipts = (event: MatrixEvent, userId: string): OwnReadReceipt[] => {
  const content: unknown = event.getContent();
  if (!isRecord(content)) return [];
  const receipts: OwnReadReceipt[] = [];
  Object.values(content).forEach((byType) => {
    if (!isRecord(byType)) return;
    Object.entries(byType).forEach(([receiptType, byUser]) => {
      if (!READ_RECEIPT_TYPES.has(receiptType) || !isRecord(byUser)) return;
      const receipt = byUser[userId];
      if (!isRecord(receipt)) return;
      const threadId = typeof receipt.thread_id === 'string' ? receipt.thread_id : undefined;
      receipts.push(threadId ? { threadId, unthreaded: false } : { unthreaded: true });
    });
  });
  return receipts;
};

/** Tracks the unread state of every joined room of the current account. */
export const useBindRoomToUnreadAtom = (
  mx: MatrixClient,
  unreadAtom: RoomToUnreadAtom = roomToUnreadAtom
) => {
  const setUnread = useSetAtom(unreadAtom);
  const store = useStore();

  useEffect(() => {
    const getIgnored = (roomId: string) =>
      ignoredRootIdSet(store.get(effectiveIgnoredThreadsAtom)[roomId]);
    const initialRooms = mx.getRooms();
    const resetAll = (rooms: Room[]) =>
      setUnread({
        type: 'RESET',
        unreadInfos: rooms.flatMap((room) => {
          const action = getRoomUnreadAction(mx, room, getIgnored(room.roomId));
          return action.type === 'PUT' ? [action.unreadInfo] : [];
        }),
      });
    resetAll(initialRooms);

    // IDs of the rooms whose counts changed and are not counted again yet.
    const pendingCounts = new Set<string>();
    /** Sets a room's entry now, which covers every count change that still waited. */
    const setEntry = (roomId: string, action: RoomToUnreadAction) => {
      pendingCounts.delete(roomId);
      setUnread(action);
    };
    const update = (room: Room) =>
      setEntry(room.roomId, getRoomUnreadAction(mx, room, getIgnored(room.roomId)));

    // Counts can change without a timeline event (another device read the room). A sync sets
    // the two counts of each thread it lists one by one, with an event each, so the room is
    // counted once after the burst and not once per event: each count is a sum over all threads.
    const updateAfterCounts = (room: Room) => {
      if (pendingCounts.has(room.roomId)) return;
      pendingCounts.add(room.roomId);
      queueMicrotask(() => {
        if (pendingCounts.has(room.roomId)) update(room);
      });
    };
    const stopWatchingRooms = new Map<string, () => void>();
    const watchRoom = (room: Room) => {
      const { roomId } = room;
      if (stopWatchingRooms.has(roomId)) return;
      const hasMainUnread = () =>
        (room.getRoomUnreadNotificationCount?.(NotificationCountType.Total) ?? 0) > 0 ||
        (room.getRoomUnreadNotificationCount?.(NotificationCountType.Highlight) ?? 0) > 0;
      const onCounts = () => updateAfterCounts(room);
      const onThread = (thread?: Thread) => {
        if (thread?.rootEvent && hasMainUnread()) updateAfterCounts(room);
      };
      const onKnownEvents = (_room: Room, eventIds: readonly string[]) => {
        if (!hasMainUnread()) return;
        const ignored = getIgnored(roomId);
        const userId = mx.getUserId();
        const isSuppressedRoot = (id: string) =>
          ignored?.has(id) || (!!userId && isSeenThreadRoot(userId, roomId, id));
        if (eventIds.some(isSuppressedRoot)) updateAfterCounts(room);
      };
      room.on(RoomEvent.UnreadNotifications, onCounts);
      room.on(ThreadEvent.New, onThread);
      room.on(ThreadEvent.Update, onThread);
      room.on(RoomEvent.KnownEventsChanged, onKnownEvents);
      stopWatchingRooms.set(roomId, () => {
        room.removeListener(RoomEvent.UnreadNotifications, onCounts);
        room.removeListener(ThreadEvent.New, onThread);
        room.removeListener(ThreadEvent.Update, onThread);
        room.removeListener(RoomEvent.KnownEventsChanged, onKnownEvents);
      });
    };
    initialRooms.forEach(watchRoom);

    const scheduleRoom = (roomId: string) => {
      const room = mx.getRoom(roomId);
      if (room) updateAfterCounts(room);
    };
    const stopReceiptProof = onReceiptProofHydrated(mx, scheduleRoom);
    const stopTrust = subscribeAgentTrust((roomId) => {
      if (roomId === undefined) mx.getRooms().forEach(updateAfterCounts);
      else scheduleRoom(roomId);
    }, mx);
    let prevIgnoredByRoom = store.get(effectiveIgnoredThreadsAtom);
    const stopIgnored = store.sub(effectiveIgnoredThreadsAtom, () => {
      const next = store.get(effectiveIgnoredThreadsAtom);
      const prev = prevIgnoredByRoom;
      prevIgnoredByRoom = next;
      for (const roomId of new Set([...Object.keys(prev), ...Object.keys(next)])) {
        if (prev[roomId] !== next[roomId]) scheduleRoom(roomId);
      }
    });
    const stopSeenRoots = onSeenThreadRootsChange((roomId, _eventId, reason) => {
      // A local prune follows the receipt echo; don't restore stale server counts over it.
      if (reason !== 'forget') scheduleRoom(roomId);
    });

    const handleTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      event,
      room,
      toStartOfTimeline,
      removed,
      data
    ) => {
      if (!room || removed || reactionOrEditEvent(event)) return;
      if (data.liveEvent && !toStartOfTimeline) {
        update(room);
        return;
      }
      const timelineSet = data.timeline?.getTimelineSet?.();
      if (
        data.timeline === room.getLiveTimeline() ||
        (timelineSet && room.threadsTimelineSets?.some((list) => list === timelineSet))
      ) {
        // Pagination and cache hydration can reveal suppressed roots without a count event.
        updateAfterCounts(room);
      }
    };
    const handleReceipt = (event: MatrixEvent, room: Room) => {
      const userId = mx.getUserId();
      const receipts = userId ? getOwnReadReceipts(event, userId) : [];
      // Other members' receipts do not change what this user has read.
      if (receipts.length === 0) return;
      setEntry(
        room.roomId,
        toUnreadAction(mx, room, sendingOwnReceipt ? receipts : [], getIgnored(room.roomId))
      );
    };
    const handleRoom = (room: Room) => {
      watchRoom(room);
      update(room);
    };
    const handleDeleteRoom = (roomId: string) => {
      stopWatchingRooms.get(roomId)?.();
      stopWatchingRooms.delete(roomId);
      setEntry(roomId, { type: 'DELETE', roomId });
    };
    // Muting a room, or unmuting it, changes whether its unread messages show.
    const handleAccountData = (event: MatrixEvent) => {
      if (matchesEnum(event.getType(), EventType.PushRules)) resetAll(mx.getRooms());
    };

    mx.on(RoomEvent.Timeline, handleTimeline);
    mx.on(RoomEvent.Receipt, handleReceipt);
    mx.on(RoomEvent.MyMembership, update);
    mx.on(ClientEvent.Room, handleRoom);
    mx.on(ClientEvent.DeleteRoom, handleDeleteRoom);
    mx.on(ClientEvent.AccountData, handleAccountData);
    return () => {
      pendingCounts.clear();
      stopIgnored();
      stopTrust();
      stopSeenRoots();
      stopReceiptProof();
      mx.removeListener(RoomEvent.Timeline, handleTimeline);
      mx.removeListener(RoomEvent.Receipt, handleReceipt);
      mx.removeListener(RoomEvent.MyMembership, update);
      mx.removeListener(ClientEvent.Room, handleRoom);
      mx.removeListener(ClientEvent.DeleteRoom, handleDeleteRoom);
      mx.removeListener(ClientEvent.AccountData, handleAccountData);
      stopWatchingRooms.forEach((stop) => stop());
    };
  }, [mx, setUnread, store]);
};
