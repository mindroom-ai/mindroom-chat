import { RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import {
  buildThreadReplyCountMap,
  getThreadReplyEventsForRoot,
} from '../event-store/threads/threadUtils';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import type { TimelineEventEntry } from '../event-store/timeline/roomTimelineEvents';
import type { TimelineRange } from '../event-store/timeline/timelinePagination';
import {
  isSilentScheduledEvent,
  readSilentRun,
  silentRunWireReference,
  type SilentRun,
} from '../matrix/protocol/silentScheduleRun';
import { parseThreadForkRef } from '../matrix/protocol/threadFork';
import { isThreadSummaryEvent } from '../matrix/protocol/threadSummary';
import { rowOwnsUnread, timelineRow, type FoldBreakRow } from './timelineRowFold';
import {
  quietReplyTarget,
  readQuietReply,
  readQuietWake,
  trustedInRoom,
  type FoldedWake,
  type QuietReplyContext,
} from './quietReply';
import { getMemberEventKindForEvent, type MemberEventKind } from '../messages/useMemberEventParser';

/** Fewer consecutive membership events than this stay ungrouped. */
export const MIN_FOLDED_MEMBERSHIP_EVENTS = 3;

export type MembershipFoldSummary = {
  total: number;
  joined: number;
  left: number;
  invited: number;
  requested: number;
  kicked: number;
  banned: number;
  unbanned: number;
  profileChanges: number;
};

type FoldSpan = {
  /** The ID of the run's first event, whose row draws the fold's break. */
  key: string;
  /** The IDs of the run's events, in timeline order. */
  eventIds: readonly string[];
  /**
   * The events held by a closed fold: its members, intervening rowless and skipped events,
   * and its own absorbed wakes (which can lie outside the contiguous span).
   */
  spanIds: readonly string[];
};

export type MembershipFold = FoldSpan & { summary: MembershipFoldSummary };
export type FoldedSilentRun = (
  | (SilentRun & { nativeThreadId?: undefined })
  | (NonNullable<ReturnType<typeof readQuietReply>> & {
      taskId?: undefined;
      agent?: undefined;
      description?: undefined;
      prompt?: undefined;
    })
) & { wake?: FoldedWake };
export type SilentRunFold = FoldSpan & { runs: readonly FoldedSilentRun[] };

export type MembershipFoldRules = {
  /** Events hidden by other timeline rules that pass through without breaking a run. */
  isSkipped: (event: MatrixEvent) => boolean;
  /** Event IDs whose positions a fold must leave intact (for example, jump targets). */
  pinnedIds: ReadonlySet<string>;
};

type MembershipFoldState = {
  fold: MembershipFold | SilentRunFold;
  open: boolean;
  row?: FoldBreakRow;
};

const MEMBERSHIP_BREAK: FoldBreakRow = { unread: true };
const AUDIT_BREAK: FoldBreakRow = { dated: true };
const QUIET_REPLY_BREAK: FoldBreakRow = { dated: true, unread: true };

/** Timeline folds keyed by their first event. Audit folds always project to one row. */
export type MembershipFoldView = {
  breaks: ReadonlyMap<string, MembershipFoldState>;
};

export const EMPTY_MEMBERSHIP_FOLD_VIEW: MembershipFoldView = { breaks: new Map() };

type SummaryBucketKey = Exclude<keyof MembershipFoldSummary, 'total'>;

const bucketForMemberKind = (kind: MemberEventKind): SummaryBucketKey | undefined => {
  switch (kind) {
    case 'joined':
      return 'joined';
    case 'left':
      return 'left';
    case 'invited':
    case 'acceptedRequest':
      return 'invited';
    case 'requested':
      return 'requested';
    case 'kicked':
      return 'kicked';
    case 'banned':
      return 'banned';
    case 'unbanned':
      return 'unbanned';
    case 'changedName':
    case 'removedName':
    case 'changedAvatar':
    case 'removedAvatar':
      return 'profileChanges';
    default:
      return undefined;
  }
};

export const isFoldableMembershipEvent = (event: MatrixEvent): boolean =>
  event.getType() === 'm.room.member' && event.getStateKey() !== undefined;

/**
 * Counts a run's events as their rows read: each by the sentence `useMemberEventParser` gives it.
 * A redacted event, which shows only with hidden events, keeps its `membership`, so its row still
 * reads as a ban, an invitation or a request, and it counts as one.
 */
export const summarizeMembershipRun = (events: readonly MatrixEvent[]): MembershipFoldSummary => {
  const buckets: Record<SummaryBucketKey, Set<string>> = {
    joined: new Set(),
    left: new Set(),
    invited: new Set(),
    requested: new Set(),
    kicked: new Set(),
    banned: new Set(),
    unbanned: new Set(),
    profileChanges: new Set(),
  };

  for (const event of events) {
    const bucket = bucketForMemberKind(getMemberEventKindForEvent(event));
    if (bucket) {
      buckets[bucket].add(event.getStateKey() ?? '');
    }
  }

  return {
    total: events.length,
    joined: buckets.joined.size,
    left: buckets.left.size,
    invited: buckets.invited.size,
    requested: buckets.requested.size,
    kicked: buckets.kicked.size,
    banned: buckets.banned.size,
    unbanned: buckets.unbanned.size,
    profileChanges: buckets.profileChanges.size,
  };
};

/**
 * Groups consecutive matching visible rows, across dates and rowless or skipped events.
 * A structural break ends the current run before reading the row; a pin leaves it out entirely.
 */
export const planFolds = <T>(
  events: readonly MatrixEvent[],
  rules: {
    isSkipped: MembershipFoldRules['isSkipped'];
    pinnedIds?: ReadonlySet<string>;
    breakBefore?: (event: MatrixEvent, index: number) => boolean;
    omit?: ReadonlySet<string>;
  },
  min: number,
  read: (event: MatrixEvent) => T | undefined
): (FoldSpan & { values: T[] })[] => {
  const folds: (FoldSpan & { values: T[] })[] = [];
  let values: T[] = [];
  let eventIds: string[] = [];
  let spanIds: string[] = [];
  let passedIds: string[] = [];

  const flush = () => {
    const key = eventIds[0];
    if (key && values.length >= min) {
      folds.push({
        key,
        eventIds,
        spanIds: spanIds.length === eventIds.length ? eventIds : spanIds,
        values,
      });
    }
    values = [];
    eventIds = [];
    spanIds = [];
    passedIds = [];
  };

  for (const [index, event] of events.entries()) {
    if (rules.breakBefore?.(event, index)) flush();
    const id = event.getId();
    if (!id || rules.omit?.has(id)) continue;
    if (rules.pinnedIds?.has(id)) {
      flush();
      continue;
    }
    if (isRowlessTimelineEvent(event) || rules.isSkipped(event)) {
      if (values.length > 0) passedIds.push(id);
      continue;
    }
    const value = read(event);
    if (value === undefined) flush();
    else {
      values.push(value);
      eventIds.push(id);
      spanIds.push(...passedIds, id);
      passedIds = [];
    }
  }
  flush();
  return folds;
};

export const planMembershipFolds = (events: readonly MatrixEvent[], rules: MembershipFoldRules) =>
  planFolds(events, rules, MIN_FOLDED_MEMBERSHIP_EVENTS, (event) =>
    isFoldableMembershipEvent(event) ? event : undefined
  ).map(({ values, ...span }): MembershipFold => ({
    ...span,
    summary: summarizeMembershipRun(values),
  }));

export const planSilentRunFolds = (
  events: readonly MatrixEvent[],
  isSkipped: MembershipFoldRules['isSkipped'],
  context?: QuietReplyContext,
  threadRoot?: MatrixEvent
) => {
  const runs = new Map<string, FoldedSilentRun>();
  const byId = new Map<string, MatrixEvent>();
  const responses = new Map<string, MatrixEvent | null>();
  const absorbed = new Set<string>();
  const pairWakes = context && !context.keepWakes;
  const rootId = threadRoot?.getId();
  if (pairWakes && rootId && threadRoot) byId.set(rootId, threadRoot);
  const loadedReplies =
    pairWakes && (rootId || context.showThreadRepliesInRoom)
      ? buildThreadReplyCountMap(
          events.filter((event) => !event.status && event.isRelation(RelationType.Thread))
        )
      : undefined;
  for (const event of events) {
    const id = event.getId();
    if (!id || isRowlessTimelineEvent(event)) continue;
    const audit = readSilentRun(event);
    if (pairWakes) {
      byId.set(id, event);
      const target = audit?.triggerEventId ?? quietReplyTarget(event);
      // A second response keeps its prompt visible, even if that response has its own fold.
      if (target && !event.isRedacted())
        responses.set(target, responses.has(target) ? null : event);
    }
    if (isSkipped(event)) continue;
    const run = audit ?? (context && readQuietReply(event, context));
    if (run) runs.set(id, run);
  }
  if (context) {
    for (const [target, response] of responses) {
      if (!response) continue;
      const run = runs.get(response.getId() ?? '');
      const trigger = byId.get(target);
      if (
        !run ||
        !trigger ||
        runs.has(target) ||
        isSkipped(trigger) ||
        (run.taskId !== undefined && !trustedInRoom(response, context.room))
      )
        continue;
      const loadedRootReplies = loadedReplies?.get(target);
      const isRoot =
        target === rootId || (context.showThreadRepliesInRoom && loadedRootReplies !== undefined);
      if (
        isRoot &&
        ((run.taskId === undefined
          ? !response.isRelation(RelationType.Thread) || response.threadRootId !== target
          : target !== rootId ||
            silentRunWireReference(response) !== target ||
            getThreadReplyEventsForRoot(events, target).some(
              (reply) =>
                reply.status ||
                reply.getType() !== 'm.room.message' ||
                reply.isRedacted() ||
                !isThreadSummaryEvent(reply) ||
                !trustedInRoom(reply, context.room)
            )) ||
          parseThreadForkRef(trigger.getOriginalContent()) ||
          context.forksByThread?.has(target))
      )
        continue;
      // Only native replies loaded on this surface can count toward the root's ownership.
      const wake = readQuietWake(trigger, context, isRoot ? loadedRootReplies : undefined);
      if (!wake) continue;
      absorbed.add(target);
      run.wake = wake;
    }
  }
  return planFolds(events, { isSkipped, omit: absorbed }, 1, (event) =>
    runs.get(event.getId() ?? '')
  ).map(({ values, ...span }): SilentRunFold => {
    const wakes = values.flatMap(({ wake }) => (wake ? [wake.event.getId()!] : []));
    return {
      ...span,
      spanIds: wakes.length ? [...span.spanIds, ...wakes] : span.spanIds,
      runs: values,
    };
  });
};

export const viewMembershipFolds = (
  folds: readonly MembershipFold[],
  isOpen: (fold: MembershipFold) => boolean,
  silentFolds: readonly SilentRunFold[] = []
): MembershipFoldView => {
  if (folds.length === 0 && silentFolds.length === 0) return EMPTY_MEMBERSHIP_FOLD_VIEW;
  const breaks = new Map<string, MembershipFoldState>();
  for (const fold of folds) {
    const open = isOpen(fold);
    breaks.set(fold.key, open ? { fold, open } : { fold, open, row: MEMBERSHIP_BREAK });
  }
  for (const fold of silentFolds) {
    const row = fold.runs.some(({ taskId, wake }) => taskId === undefined || wake)
      ? QUIET_REPLY_BREAK
      : AUDIT_BREAK;
    breaks.set(fold.key, { fold, open: false, row });
  }
  return { breaks };
};

/**
 * The room's rows as the timeline lists them: every loaded row, with each closed fold as one row.
 * The virtual list and jumps count projected rows, so they cannot land inside a closed fold.
 * The timeline resolves its message anchors in loaded-row order before projecting the window.
 */
export type RoomRowProjection = {
  /** The one unprojected list, in source order. */
  source: readonly MatrixEvent[];
  /** A closed fold's row holds the fold's first event. */
  rows: MatrixEvent[];
  /**
   * The rows' places in the loaded timeline. A closed fold's row stands at the end of its span.
   */
  entries: TimelineEventEntry[];
  /** How many loaded rows the rows stand for. */
  loadedCount: number;
  /** Each row's first loaded row. Without a closed fold the rows are the loaded rows: undefined. */
  loadedStarts?: readonly number[];
  /**
   * The row of each loaded event a closed fold holds, by its ID: the fold's events, its first one
   * too, the rowless and skipped ones between them, and any absorbed trigger wakes.
   */
  foldedRows: ReadonlyMap<string, number>;
};

const NO_FOLDED_ROWS: ReadonlyMap<string, number> = new Map();

/**
 * Lists the loaded rows with each closed fold as one row. A fold's run reaches from its first
 * event to its last: the rowless and hidden events between them, which draw nothing, go with it.
 */
export const projectRoomRows = (
  events: MatrixEvent[],
  entries: TimelineEventEntry[],
  view: MembershipFoldView
): RoomRowProjection => {
  let closed = false;
  const wakes = new Set<string>();
  view.breaks.forEach(({ open, fold }) => {
    if (open) return;
    closed = true;
    if ('runs' in fold) {
      for (const { wake } of fold.runs) if (wake) wakes.add(wake.event.getId()!);
    }
  });
  if (!closed) {
    return {
      source: events,
      rows: events,
      entries,
      loadedCount: events.length,
      foldedRows: NO_FOLDED_ROWS,
    };
  }
  // As where the rows are read by their index: the entries pair with the events.
  const paired = entries.length === events.length;
  const rows: MatrixEvent[] = [];
  const rowEntries: TimelineEventEntry[] = [];
  const loadedStarts: number[] = [];
  const foldedRows = new Map<string, number>();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event) continue;
    const id = event.getId() ?? '';
    if (wakes.has(id)) continue;
    const state = view.breaks.get(id);
    const lastId = state && !state.open ? state.fold.eventIds.at(-1) : undefined;
    let last = index;
    if (state && lastId) {
      while (last < events.length && events[last]?.getId() !== lastId) last += 1;
      // A fold of other rows than these: its first event is a row of its own.
      if (last === events.length) last = index;
      else for (const heldId of state.fold.spanIds) foldedRows.set(heldId, rows.length);
    }
    loadedStarts.push(index);
    rows.push(event);
    const entry = entries[index];
    const lastEntry = entries[last];
    if (paired && entry && lastEntry) {
      rowEntries.push(last === index ? entry : { event, absoluteIndex: lastEntry.absoluteIndex });
    }
    index = last;
  }
  return {
    source: events,
    rows,
    entries: paired ? rowEntries : entries,
    loadedCount: events.length,
    loadedStarts,
    foldedRows,
  };
};

/** Closed fold members, including their anchors, cannot host ordinary inline content. */
export const isFoldMember = (projection: RoomRowProjection | undefined, id: string): boolean =>
  projection?.foldedRows.has(id) ?? false;

/** The drawn row of a closed fold member, including the member that anchors it. */
export const foldedRowAnchor = (projection: RoomRowProjection | undefined, id: string) => {
  const row = projection?.foldedRows.get(id);
  return row === undefined ? undefined : projection?.rows[row]?.getId();
};

/** The row that holds the loaded row at `loadedIndex`; past the last loaded row, the row count. */
export const rowIndexOfLoaded = (
  { loadedStarts, loadedCount, rows }: RoomRowProjection,
  loadedIndex: number
): number => {
  if (!loadedStarts) return loadedIndex;
  if (loadedIndex >= loadedCount) return rows.length;
  let low = 0;
  let high = loadedStarts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((loadedStarts[middle] ?? 0) <= loadedIndex) low = middle;
    else high = middle - 1;
  }
  return low;
};

/** Map a source event to its row; a geometric landing position is not fold membership. */
export const projectedSourceIndex = (projection: RoomRowProjection, sourceIndex: number) => {
  const event = projection.source[sourceIndex];
  const id = event?.getId();
  if (!id) return undefined;
  const folded = projection.foldedRows.get(id);
  if (folded !== undefined) return folded;
  const index = rowIndexOfLoaded(projection, sourceIndex);
  return projection.rows[index] === event ? index : undefined;
};

/** Project the original receipt evidence onto the first drawn row that represents unread. */
export const roomUnreadBoundary = (
  entries: readonly TimelineEventEntry[],
  projection: RoomRowProjection,
  view: MembershipFoldView,
  readUpto: number | undefined,
  isSkipped: (event: MatrixEvent) => boolean,
  room?: Room
) => {
  let divider: { id: string; index: number } | undefined;
  let firstSourceQuiet: boolean | undefined;
  if (readUpto === undefined) return { divider, firstSourceQuiet };
  const rowOptions = { membershipFolds: view, isMessageHidden: isSkipped };
  for (const [sourceIndex, { event, absoluteIndex }] of entries.entries()) {
    if (absoluteIndex <= readUpto) continue;
    const index = projectedSourceIndex(projection, sourceIndex);
    if (index === undefined || isSkipped(event)) continue;
    const drawn = projection.rows[index]!;
    const row = timelineRow(drawn, rowOptions);
    if (
      !rowOwnsUnread(row) ||
      (event !== drawn && isRowlessTimelineEvent(event)) ||
      isSilentScheduledEvent(event, room)
    )
      continue;
    firstSourceQuiet ??= !!row.silent;
    if (!divider || index < divider.index) divider = { id: row.id, index };
    if (!projection.loadedStarts || index === 0) break;
  }
  return { divider, firstSourceQuiet };
};

/**
 * The rows that hold the loaded rows of `range`. A closed fold the range starts or ends inside
 * is in it whole: a page of history can bring earlier events of the run a window starts with.
 * A range that ends past the loaded rows ends with the last row.
 */
export const rowRangeOfLoaded = (
  projection: RoomRowProjection,
  range: TimelineRange
): TimelineRange => {
  if (!projection.loadedStarts) return range;
  const start = rowIndexOfLoaded(projection, Math.max(range.start, 0));
  if (range.end <= range.start) return { start, end: start };
  const lastLoaded = Math.min(range.end, projection.loadedCount) - 1;
  return { start, end: rowIndexOfLoaded(projection, lastLoaded) + 1 };
};

/** The loaded rows the rows of `range` stand for. */
export const loadedRangeOfRows = (
  { loadedStarts, loadedCount }: RoomRowProjection,
  range: TimelineRange
): TimelineRange => {
  if (!loadedStarts) return range;
  const loadedIndex = (row: number) =>
    row >= loadedStarts.length ? loadedCount : (loadedStarts[Math.max(row, 0)] ?? loadedCount);
  return { start: range.start === 0 ? 0 : loadedIndex(range.start), end: loadedIndex(range.end) };
};

/** The height the list gave each row of the window it last rendered, by event ID. */
export type FoldedRowSizes = ReadonlyMap<string, number>;

/**
 * The height of the rows of the last render that a fold now holds, or 0 when it held none: the
 * members, including intervening events and any absorbed wakes, that had a row then.
 */
export const heldFoldHeight = (sizes: FoldedRowSizes, fold: FoldSpan): number => {
  if (sizes.size === 0) return 0;
  let px = 0;
  for (const id of fold.spanIds) px += sizes.get(id) ?? 0;
  return px;
};

/**
 * The room's list as it last rendered: what a fold that forms over its rows takes the place of,
 * and what the rows of a fold that comes apart take the place of.
 */
export type RenderedRoomRows = {
  sizes: FoldedRowSizes;
  /** The folds of that render. */
  view: MembershipFoldView;
  /** The list itself: its record of the heights it measured, by row key, which it lays rows out by. */
  list?: { itemSizeCache: Map<string | number | bigint, number> };
};

/**
 * Whether a closed fold took the place of rows of the last render beside its first event's own:
 * it formed over them, or grew over them. A fold the reader closed did too, but its row is on
 * screen and measures itself: not that one.
 */
export const foldFormedOverRows = (
  { sizes, view: before }: RenderedRoomRows,
  { fold, open }: MembershipFoldState
): boolean =>
  !open &&
  before.breaks.get(fold.key)?.open !== true &&
  fold.spanIds.some((id) => id !== fold.key && sizes.has(id));
