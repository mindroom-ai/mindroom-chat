import type { Dispatch, SetStateAction } from 'react';
import type { EventTimeline, MatrixEvent, Room } from 'matrix-js-sdk';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { isThreadLinkMarker } from '../../matrix/protocol/threadLinks';
import { getLinkedTimelines } from './linkedTimelines';
import { isRoomTimelineAtLiveEnd } from './timelineScrollUtils';

/** Half-open window `[start, end)` of rendered rows. */
export type TimelineRange = {
  start: number;
  end: number;
};

type TimelineAnchors = {
  /** First and last rows, with intervening rows retained as ordered fallback anchors. */
  anchors: readonly MatrixEvent[];
  followEnd: boolean;
  classic?: boolean;
  awaitingAudits?: readonly MatrixEvent[];
  /** The one row beyond a live-linked window, if it stops just short of live. */
  after?: MatrixEvent;
  /** Pending status at commit, before echoes can clear it on the same event objects. */
  pending?: readonly MatrixEvent[];
  /** Stable outside neighbors of pending boundaries. */
  beforePendingStart?: MatrixEvent;
  afterPendingEnd?: MatrixEvent;
};

export type TimelineWindow = TimelineAnchors & {
  /** A tail append changes the fallback snapshot, not which window to render. */
  liveAppend?: { current?: TimelineAnchors };
};

export const committedTimelineWindow = (window: TimelineWindow): TimelineAnchors =>
  window.liveAppend?.current ?? window;

/** The linked chain the room view renders from, and the window of it that is mounted. */
export type Timeline = {
  linkedTimelines: EventTimeline[];
  window: TimelineWindow;
  /** Explicit invalidation for SDK mutations that do not change the chain. */
  rowsRevision?: number;
  /** A single saved row for an explicit address, not an SDK context chain. */
  cachedPermalinkEventId?: string;
};

export const repaintTimelineRows = (timeline: Timeline): Timeline => ({
  ...timeline,
  rowsRevision: (timeline.rowsRevision ?? 0) + 1,
});

type VisibilityFlag = 'hideMembershipEvents' | 'hideNickAvatarEvents' | 'showHiddenEvents';

export type RecalibrateFilterOpts = Record<VisibilityFlag, boolean> & {
  room: Room;
  threadId: string | undefined;
  ignoredUsersSet: Set<string>;
  showThreadRepliesInRoom?: boolean;
};

export type RoomUnreadInfo = {
  readUptoEventId: string;
  inLiveTimeline: boolean;
  /** Jump to the read marker when the room opens. */
  scrollTo: boolean;
};

const unfilteredSet = (room: Room) => room.getUnfilteredTimelineSet();

/** The timeline sync appends to: the live end of the room's unfiltered set. */
export const getLiveTimeline = (room: Room): EventTimeline => unfilteredSet(room).getLiveTimeline();

/** The loaded timeline that holds `eventId`, if any. */
export const getEventTimeline = (room: Room, eventId: string): EventTimeline | undefined =>
  unfilteredSet(room).getTimelineForEvent(eventId) ?? undefined;

const getTimelinesEventsCount = (timelines: EventTimeline[]): number =>
  timelines.reduce((total, timeline) => total + timeline.getEvents().length, 0);

/** Index of `eventId` within `eventTimeline`, counted across the whole linked chain. */
export const getEventIdAbsoluteIndex = (
  chain: EventTimeline[],
  holder: EventTimeline,
  eventId: string
): number | undefined => {
  const holderPosition = chain.indexOf(holder);
  if (holderPosition === -1) return undefined;
  const indexInHolder = holder.getEvents().findIndex((event) => event.getId() === eventId);
  if (indexInHolder === -1) return undefined;
  return getTimelinesEventsCount(chain.slice(0, holderPosition)) + indexInHolder;
};

/** Index of `eventId` across the linked chain, whichever timeline holds it. */
export const getLinkedTimelinesEventAbsoluteIndex = (
  chain: EventTimeline[],
  eventId: string
): number | undefined => {
  let offset = 0;
  for (const timeline of chain) {
    const events = timeline.getEvents();
    const index = events.findIndex((event) => event.getId() === eventId);
    if (index !== -1) return offset + index;
    offset += events.length;
  }
  return undefined;
};

const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a === b || (a.length === b.length && a.every((item, index) => item === b[index]));

export const sameTimelines = (a: EventTimeline[], b: EventTimeline[]): boolean => sameItems(a, b);
export const sameTimelineWindow = (first: TimelineWindow, second: TimelineWindow): boolean => {
  const a = committedTimelineWindow(first);
  const b = committedTimelineWindow(second);
  return (
    a.followEnd === b.followEnd &&
    a.classic === b.classic &&
    a.after === b.after &&
    a.beforePendingStart === b.beforePendingStart &&
    a.afterPendingEnd === b.afterPendingEnd &&
    sameItems(a.anchors, b.anchors) &&
    sameItems(a.pending ?? [], b.pending ?? []) &&
    sameItems(a.awaitingAudits ?? [], b.awaitingAudits ?? [])
  );
};

export const anchorTimelineWindow = (
  rows: MatrixEvent[],
  range: TimelineRange,
  liveLinked: boolean,
  classic?: boolean
): TimelineWindow => {
  const anchors = rows.slice(range.start, range.end);
  const pendingStart = anchors[0]?.status;
  const pendingEnd = anchors.at(-1)?.status;
  const stableNeighbor = (i: number, step: 1 | -1) => {
    while (rows[i]?.status) i += step;
    return rows[i];
  };
  const followEnd = isRoomTimelineAtLiveEnd(liveLinked, range.end >= rows.length);
  return {
    anchors,
    followEnd,
    liveAppend: followEnd ? {} : undefined,
    after: isRoomTimelineAtLiveEnd(liveLinked, range.end === rows.length - 1)
      ? rows[range.end]
      : undefined,
    pending: pendingStart || pendingEnd ? anchors.filter((row) => row.status) : undefined,
    beforePendingStart: pendingStart ? stableNeighbor(range.start - 1, -1) : undefined,
    afterPendingEnd: pendingEnd ? stableNeighbor(range.end, 1) : undefined,
    classic: classic || undefined,
  };
};

/** The row just beyond a live-linked window may leave before the next commit. */
export const roomWindowFollowsEnd = (
  window: TimelineWindow,
  rows: MatrixEvent[],
  liveLinked: boolean
): boolean => {
  const after = window.after;
  const afterId = after?.getId();
  return isRoomTimelineAtLiveEnd(
    liveLinked,
    window.followEnd ||
      (!!after &&
        !rows.some((row) => row === after || (afterId !== undefined && row.getId() === afterId)))
  );
};

/** Resolve in chain order, never in sent-time order. */
export const resolveTimelineWindow = (
  source: TimelineWindow,
  rows: MatrixEvent[],
  liveLinked: boolean,
  limit: number,
  classic?: boolean
): TimelineRange => {
  const window = committedTimelineWindow(source);
  const { anchors, pending, beforePendingStart, afterPendingEnd } = window;
  const latest = () => ({ start: Math.max(rows.length - limit, 0), end: rows.length });
  if (!anchors.length || (classic && !window.classic)) return latest();
  const follows = roomWindowFollowsEnd(window, rows, liveLinked);
  const withRevealedAudits = (start: number) => {
    // Reveal startup audits adjoining the opening edge, not history beyond them.
    while (start > 0 && window.awaitingAudits?.includes(rows[start - 1]!)) start -= 1;
    return start;
  };
  const firstAnchor = anchors[0]!;
  const lastAnchor = anchors.at(-1)!;
  const first = rows.indexOf(firstAnchor);
  const last = follows ? rows.length - 1 : rows.indexOf(lastAnchor);
  const pendingEdge = pending?.[0] === firstAnchor || (!follows && pending?.at(-1) === lastAnchor);
  if (first >= 0 && last >= first && !pendingEdge)
    return { start: withRevealedAudits(first), end: last + 1 };

  const byRef = new Map(rows.map((row, index) => [row, index]));
  const byId = new Map(rows.map((row, index) => [row.getId(), index]));
  const indexOf = (row: MatrixEvent) => {
    const id = row.getId();
    return byRef.get(row) ?? (id === undefined ? undefined : byId.get(id));
  };
  const survivors = anchors.flatMap((row) => {
    const index = indexOf(row);
    return index === undefined ? [] : [{ row, index }];
  });
  if (!survivors.length) return latest();
  const pendingRows = new Set(pending);
  // Pending neighbors can move together or pass a stationary anchor. Only a crossing
  // of a row that was already settled proves an edge no longer borders the conversation.
  const edgeIndex = (inward: 1 | -1, outside: MatrixEvent | undefined) => {
    const edge = inward === 1 ? 0 : survivors.length - 1;
    if (!pendingRows.has(survivors[edge]!.row)) return survivors[edge]!.index;
    const isStable = ({ row }: (typeof survivors)[number]) => !pendingRows.has(row);
    const inside = (inward === 1 ? survivors.find(isStable) : survivors.findLast(isStable))?.index;
    const outer = outside ? indexOf(outside) : undefined;
    for (let i = edge; survivors[i]; i += inward) {
      const { row, index } = survivors[i]!;
      const crossed =
        (inside !== undefined && (inside - index) * inward < 0) ||
        (outer !== undefined && (outer - index) * inward > 0);
      if (!pendingRows.has(row) || !crossed) return index;
    }
    return survivors[edge]!.index;
  };
  const start = edgeIndex(1, beforePendingStart);
  const end = follows ? rows.length - 1 : edgeIndex(-1, afterPendingEnd);
  return { start: withRevealedAudits(Math.min(start, end)), end: Math.max(start, end) + 1 };
};

/** Position of the focused event in the rendered room order, or `fallbackIndex`. */
export const getFocusedRoomEventIndex = (
  events: MatrixEvent[],
  eventId: string | undefined,
  fallbackIndex: number
): number => {
  if (!eventId) return fallbackIndex;
  const index = events.findIndex((event) => event.getId() === eventId);
  return index === -1 ? fallbackIndex : index;
};

export const getEmptyTimeline = (): Timeline => ({
  linkedTimelines: [],
  window: { anchors: [], followEnd: false },
});

export const getInitialTimeline = (room: Room): Timeline => ({
  linkedTimelines: getLinkedTimelines(getLiveTimeline(room)),
  window: { anchors: [], followEnd: true },
});

/** Jump to the live window without rereading an unchanged source chain. */
export const resetTimelineWindow =
  (room: Room) =>
  (current: Timeline): Timeline => {
    const next = getInitialTimeline(room);
    return sameTimelines(current.linkedTimelines, next.linkedTimelines)
      ? { ...current, window: next.window, cachedPermalinkEventId: undefined }
      : next;
  };

/** Adopt newly linked segments, provided the view still shows this chain. */
export const adoptLinkedTimelines = (
  setTimeline: Dispatch<SetStateAction<Timeline>>,
  chainBefore: EventTimeline[],
  edge: EventTimeline
): void => {
  const linkedTimelines = getLinkedTimelines(edge);
  setTimeline((current) =>
    sameTimelines(current.linkedTimelines, chainBefore) ? { ...current, linkedTimelines } : current
  );
};

/**
 * Where the reader's read marker sits in the room, or undefined when there is nothing unread to
 * point at (no receipt yet, or nothing after the receipt but the reader's own events).
 *
 * The SDK answers `getEventReadUpTo` only for an event it has loaded. A room the reader left
 * further back than the synced rows still has its receipt: it points at an event outside the
 * live timeline, which the New Messages line marks once a page loads it.
 */
export const getRoomUnreadInfo = (room: Room, scrollTo = false): RoomUnreadInfo | undefined => {
  const userId = room.myUserId ?? room.client?.getUserId?.();
  if (!userId) return undefined;
  const readUptoEventId =
    room.getEventReadUpTo(userId) ?? room.getReadReceiptForUserId?.(userId)?.eventId;
  if (!readUptoEventId) return undefined;
  const liveEvents = getLiveTimeline(room).getEvents();
  const readIndex = liveEvents.findIndex((event) => event.getId() === readUptoEventId);
  // The reader's own events (including restored local echoes) and silent runs add no unread rows.
  if (
    readIndex >= 0 &&
    liveEvents
      .slice(readIndex + 1)
      .every(
        (e) => e.getSender() === userId || isThreadLinkMarker(e) || isSilentScheduledEvent(e, room)
      )
  )
    return undefined;
  return { readUptoEventId, inLiveTimeline: readIndex >= 0, scrollTo };
};
