import type { Dispatch, SetStateAction } from 'react';
import type { EventTimeline, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  isSilentRunAuditCandidate,
  isSilentScheduledEvent,
} from '../../matrix/protocol/silentScheduleRun';
import { isThreadLinkMarker } from '../../matrix/protocol/threadLinks';
import { getLinkedTimelines } from './linkedTimelines';
import { isRoomTimelineAtLiveEnd } from './timelineScrollUtils';

/** Half-open window `[start, end)` of rendered rows. */
export type TimelineRange = {
  start: number;
  end: number;
};

export type TimelineWindow = {
  /** First and last rows, with intervening rows retained as ordered fallback anchors. */
  anchors: readonly MatrixEvent[];
  followEnd: boolean;
  classic?: boolean;
  awaitingAudits?: readonly MatrixEvent[];
  /** The one row beyond a live-linked window, if it stops just short of live. */
  after?: MatrixEvent;
};

/** The linked chain the room view renders from, and the window of it that is mounted. */
export type Timeline = {
  linkedTimelines: EventTimeline[];
  window: TimelineWindow;
  /** A single saved row for an explicit address, not an SDK context chain. */
  cachedPermalinkEventId?: string;
};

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

export const timelineToEventsCount = (timeline: EventTimeline): number =>
  timeline.getEvents().length;

export const getTimelinesEventsCount = (timelines: EventTimeline[]): number =>
  timelines.reduce((total, timeline) => total + timelineToEventsCount(timeline), 0);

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

/** The newest `limit` rows of `count`. */
export const getLatestTimelineRange = (count: number, limit: number): TimelineRange => ({
  start: Math.max(count - limit, 0),
  end: count,
});

const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a === b || (a.length === b.length && a.every((item, index) => item === b[index]));

export const sameTimelines = (a: EventTimeline[], b: EventTimeline[]): boolean => sameItems(a, b);
export const sameTimelineWindow = (a: TimelineWindow, b: TimelineWindow): boolean =>
  a.followEnd === b.followEnd &&
  a.classic === b.classic &&
  a.after === b.after &&
  sameItems(a.anchors, b.anchors) &&
  sameItems(a.awaitingAudits ?? [], b.awaitingAudits ?? []);

export const needsRoomAuditKey = (row: MatrixEvent): boolean =>
  isSilentRunAuditCandidate(row.event) &&
  row.isEncrypted() &&
  (!row.getClearContent() || row.isDecryptionFailure());

export const anchorTimelineWindow = (
  rows: MatrixEvent[],
  range: TimelineRange,
  liveLinked: boolean,
  classic?: boolean
): TimelineWindow => ({
  anchors: rows.slice(range.start, range.end),
  followEnd: isRoomTimelineAtLiveEnd(liveLinked, range.end >= rows.length),
  after: isRoomTimelineAtLiveEnd(liveLinked, range.end === rows.length - 1)
    ? rows[range.end]
    : undefined,
  classic: classic || undefined,
});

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
  window: TimelineWindow,
  rows: MatrixEvent[],
  liveLinked: boolean,
  limit: number,
  classic?: boolean
): TimelineRange => {
  const { anchors } = window;
  const latest = () => getLatestTimelineRange(rows.length, limit);
  if (!anchors.length || (classic && !window.classic)) return latest();
  const follows = roomWindowFollowsEnd(window, rows, liveLinked);
  const withRevealedAudits = (start: number) => {
    // Reveal startup audits adjoining the opening edge, not history beyond them.
    while (start > 0 && window.awaitingAudits?.includes(rows[start - 1]!)) start -= 1;
    return start;
  };
  const first = rows.indexOf(anchors[0]!);
  const last = follows ? rows.length - 1 : rows.indexOf(anchors.at(-1)!);
  const pending = (row: MatrixEvent) => !!(row.status || row.getTxnId?.());
  if (
    first >= 0 &&
    last >= first &&
    !pending(anchors[0]!) &&
    (follows || !pending(anchors.at(-1)!))
  )
    return { start: withRevealedAudits(first), end: last + 1 };

  const byRef = new Map(rows.map((row, index) => [row, index]));
  const byId = new Map(rows.map((row, index) => [row.getId(), index]));
  const survivors = anchors.flatMap((row) => {
    const id = row.getId();
    const index = byRef.get(row) ?? (id === undefined ? undefined : byId.get(id));
    return index === undefined ? [] : [{ row, index }];
  });
  if (!survivors.length) return latest();
  // An echoed boundary may no longer border the conversation. Keep walking inward
  // until an edge still does, rather than following the moved row across a gap.
  const edgeIndex = (edge: number, inward: 1 | -1) => {
    let candidate = survivors[edge]!;
    while (pending(candidate.row)) {
      const next = survivors[edge + inward];
      if (!next || candidate.index + inward === next.index) break;
      candidate = next;
      edge += inward;
    }
    return candidate.index;
  };
  const start = edgeIndex(0, 1);
  const end = follows ? rows.length - 1 : edgeIndex(survivors.length - 1, -1);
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
