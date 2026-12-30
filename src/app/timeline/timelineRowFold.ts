import { RelationType, type MatrixEvent } from 'matrix-js-sdk';
import { reactionOrEditEvent } from '../matrix/room';
import type { MembershipFoldView } from './membershipFolds';
import type { ThreadTurnFoldView } from './threadTurnFolds';
import { inSameDay, minuteDifference } from '../lib/time';
import { shouldRenderUnreadDividerAt } from '../event-store/timeline/timelineScrollUtils';
import {
  getTimelineMessageKind,
  isRowlessTimelineEvent,
} from '../event-store/timeline/timelineRowTypes';

/** How one mounted row relates to the rows before it. */
type TimelineRowContext = {
  /** Shown under the row above it without its own author line. */
  collapse: boolean;
  /** This row shows attachments and its author group has more than one visible attachment. */
  multiAttachmentGroup?: boolean;
  /**
   * A reply to this displayed row needs no quote, because it shows right above: the row
   * above, or the message that every row between it and this one replies to (see `ReplyRun`).
   */
  replyAboveId?: string;
  /** The day changed since the last row with output: a date divider goes above this row. */
  dayDivider: boolean;
  /** The first row after the reader's read marker. */
  unreadDivider: boolean;
  /**
   * The first row of a run of quiet marker rows, which shows the whole run side by side: the
   * indexes of the run's later markers, in order. Each of those has `inQuietRun` and renders
   * nothing. The first row owns the dividers above the run, and a marker that joins the run
   * adds to that row without moving the markers already in it.
   */
  quietRunIndexes?: readonly number[];
  inQuietRun?: boolean;
};

/** Messages from one sender within this many minutes share one author line. */
const GROUP_MINUTES = 2;

/**
 * Message rows are parts of one turn: an agent's reply, the tool approval card it sends between
 * the reply's parts, and the summary notice after it all sit under one author line. Other events
 * group only with events of their own type.
 */
const groupKind = (event: MatrixEvent): string => {
  const type = event.getType();
  return getTimelineMessageKind(event) ? 'turn' : type;
};

/**
 * The event `event` replies to, if it is a genuine reply. A thread message with an MSC3440
 * fallback (`is_falling_back: true`) names the thread's latest event only for clients without
 * threads, so it replies to nothing.
 */
export const genuineReplyEventId = (event: MatrixEvent): string | undefined => {
  const replyEventId = event.replyEventId;
  if (!replyEventId) return undefined;
  const relation = event.getWireContent?.()?.['m.relates_to'];
  if (relation?.rel_type === RelationType.Thread && relation.is_falling_back) return undefined;
  return replyEventId;
};

/** Whether `event` continues the group of the row above it: same sender, kind, day, and soon after. */
export const continuesGroup = (above: MatrixEvent, event: MatrixEvent): boolean =>
  inSameDay(above.getTs(), event.getTs()) &&
  above.getSender() === event.getSender() &&
  groupKind(above) === groupKind(event) &&
  minuteDifference(above.getTs(), event.getTs()) < GROUP_MINUTES;

/** How a closed break participates in the mounted row context instead of its event. */
export type FoldBreakRow = {
  dated?: true;
  unread?: true;
  /** The member this break represents for adjacent replies. */
  replyAnchorId?: string;
};

type TimelineRowProjection = {
  turnFolds?: ThreadTurnFoldView;
  membershipFolds?: MembershipFoldView;
  isMessageHidden?: (event: MatrixEvent, id: string) => boolean;
};

/** The same zero-height tile rule is used when waiting for the last tile on open. */
export const omitsEmptyTimelineTile = (
  event: MatrixEvent,
  foldedIds: ReadonlySet<string> | undefined,
  hasLoadOlder: boolean
): boolean =>
  !hasLoadOlder && (reactionOrEditEvent(event) || !!foldedIds?.has(event.getId() ?? ''));

/** Read a single physical row, without indexing or walking the event list. */
export const timelineRow = (
  event: MatrixEvent,
  { turnFolds, membershipFolds, isMessageHidden }: TimelineRowProjection = {}
) => {
  const id = event.getId() ?? '';
  const turn = turnFolds?.breaks.get(id);
  const membership = membershipFolds?.breaks.get(id);
  const quiet = membership && 'count' in membership.fold ? membership.fold : undefined;
  const hiddenByTurn = turnFolds?.hiddenIds.has(id);
  const fold = turn?.row ?? (hiddenByTurn ? undefined : membership?.row);
  const silent =
    hiddenByTurn || (turn?.fold.quiet && !turn.open)
      ? undefined
      : (membership?.audit ??
        (membership && 'runs' in membership.fold ? membership.fold : undefined));
  const membershipDisclosure =
    membership && 'summary' in membership.fold ? membership.fold : undefined;
  // A scheduled or audit break is part of the context even if a plan hides the event.
  // An ordinary closed turn has a tile but is transparent to the context walk.
  const skipsContext =
    !silent &&
    !turn?.row &&
    !(quiet && membership?.open === false) &&
    (turn?.open === false || !!hiddenByTurn || !!isMessageHidden?.(event, id));
  const rowless = !skipsContext && !fold && isRowlessTimelineEvent(event);
  return {
    id,
    turn,
    membership,
    membershipDisclosure,
    quiet,
    fold,
    silent,
    skipsContext,
    rowless,
    hasMessage: !!id && !skipsContext && !fold && !rowless,
  };
};

type ContextRow = Pick<ReturnType<typeof timelineRow>, 'id' | 'fold' | 'rowless' | 'skipsContext'>;
type ReadContextRow = (event: MatrixEvent) => ContextRow;
const participates = (row: ContextRow): boolean => !!row.id && !row.skipsContext;

/** Look back only as far as the next row that can supply the requested context. */
export const previousTimelineRow = <T extends ContextRow>(
  getEvent: FoldOptions['getEvent'],
  index: number,
  read: (event: MatrixEvent) => T,
  accepts: (row: T, event: MatrixEvent) => boolean = participates,
  start = 0
) => {
  for (let i = index - 1; i >= start; i -= 1) {
    const event = getEvent(i);
    if (!event) continue;
    const row = read(event);
    if (accepts(row, event)) return { index: i, event, row };
  }
  return undefined;
};

const showsRow = (row: ContextRow): boolean => participates(row) && !row.rowless;

export const rowOwnsDate = (row: ContextRow): boolean =>
  showsRow(row) && (!row.fold || !!row.fold.dated);

export const rowOwnsUnread = (row: ContextRow): boolean =>
  showsRow(row) && (!row.fold || !!row.fold.unread);

export const startsTimelineDay = (
  event: MatrixEvent,
  above: MatrixEvent | undefined,
  showFirstDate = false
): boolean => (above ? !inSameDay(above.getTs(), event.getTs()) : showFirstDate);

/**
 * The reply quote state after a row. `targetId` is the displayed row ID that the rows down to
 * `rowId` all reply to, starting right below it: a message, the router's transcript, and the agent's
 * answer to it, or two agents answering one question. A reply to `targetId` from the next row
 * continues that run, so its quote would repeat the message right above the run. `markerIds` are
 * the quiet marker rows below `rowId`: they show right above the next row too, but are no message
 * between it and the rows above them.
 */
type ReplyRun = { rowId?: string; targetId?: string; markerIds?: readonly string[] };

type AttachmentReplyAnchors = ReadonlyMap<string, string>;

export const displayedReplyTarget = (eventId: string, anchors?: AttachmentReplyAnchors) =>
  anchors?.get(eventId) ?? eventId;

const readDisplayedReplyTarget = (event: MatrixEvent, anchors?: AttachmentReplyAnchors) => {
  const id = genuineReplyEventId(event);
  return id === undefined ? undefined : displayedReplyTarget(id, anchors);
};

/** Whether the reply's target row shows right above, possibly past other replies or markers. */
const showsAbove = (run: ReplyRun, targetId: string | undefined): boolean =>
  targetId !== undefined &&
  (targetId === run.rowId || targetId === run.targetId || !!run.markerIds?.includes(targetId));

/** The represented row right above, or the matching displayed target of the reply run. */
const replyAboveId = (
  run: ReplyRun,
  event: MatrixEvent,
  attachmentReplyAnchors: AttachmentReplyAnchors | undefined
): string | undefined => {
  const targetId = readDisplayedReplyTarget(event, attachmentReplyAnchors);
  return showsAbove(run, targetId) ? targetId : run.rowId;
};

const continueReplyRun = (
  run: ReplyRun,
  event: MatrixEvent,
  attachmentReplyAnchors: AttachmentReplyAnchors | undefined
): ReplyRun => {
  const targetId = readDisplayedReplyTarget(event, attachmentReplyAnchors);
  return { rowId: event.getId(), targetId: showsAbove(run, targetId) ? targetId : undefined };
};

const passMarker = (run: ReplyRun, event: MatrixEvent): ReplyRun => ({
  ...run,
  markerIds: [...(run.markerIds ?? []), event.getId() ?? ''],
});

/**
 * The reply run above `index`, read backwards: the quiet markers below the nearest other row, that
 * row, and the message it and the rows above it all reply to, if that message sits right above
 * them past quiet markers. A closed fold ends the run, but can stand in for its last member.
 * Matches folding from the top.
 */
const primeReplyRun = (
  getEvent: (index: number) => MatrixEvent | undefined,
  index: number,
  getRow: ReadContextRow,
  isQuietMarker: (event: MatrixEvent) => boolean,
  hasContentAfter: (event: MatrixEvent) => boolean,
  attachmentReplyAnchors: AttachmentReplyAnchors | undefined
): ReplyRun => {
  const markerIds: string[] = [];
  let rowId: string | undefined;
  let targetId: string | undefined;
  for (let above = index - 1; above >= 0; above -= 1) {
    const event = getEvent(above);
    if (!event) continue;
    const row = getRow(event);
    if (!showsRow(row)) continue;
    const { fold } = row;
    if (fold) {
      const anchor = fold.replyAnchorId;
      if (anchor) {
        if (rowId === undefined) rowId = anchor;
        else if (targetId === anchor) return { rowId, targetId, markerIds: markerIds.reverse() };
      }
      break;
    }
    if (hasContentAfter(event)) break;
    if (rowId !== undefined && event.getId() === targetId) {
      return { rowId, targetId, markerIds: markerIds.reverse() };
    }
    if (isQuietMarker(event)) {
      if (rowId === undefined) markerIds.push(event.getId() ?? '');
    } else {
      const resolvedTargetId = readDisplayedReplyTarget(event, attachmentReplyAnchors);
      if (rowId === undefined) {
        rowId = event.getId();
        targetId = resolvedTargetId;
        if (targetId === undefined) break;
      } else if (resolvedTargetId !== targetId) break;
    }
  }
  return { rowId, markerIds: markerIds.reverse() };
};

export type ThreadAuthorContinuation = (index: number, event: MatrixEvent) => boolean;

type FoldOptions = {
  /** The virtual indexes that render, ascending. */
  indexes: readonly number[];
  getEvent: (index: number) => MatrixEvent | undefined;
  getRow?: ReadContextRow;
  /** Visible content after a row interrupts grouping, but has no timeline position of its own. */
  hasContentAfter?: (event: MatrixEvent) => boolean;
  /** An independent row with no speech chrome. It keeps its date and reply placement. */
  breaksAuthorGroup?: (event: MatrixEvent) => boolean;
  /** A thread canvas may continue its prose row past invisible relation traffic. */
  continuesAfterMetadata?: ThreadAuthorContinuation;
  /** Number of visible attachments on a row, including members of a grouped send. */
  countAttachments?: (event: MatrixEvent) => number;
  /** Grouped attachment members are represented by their send's anchor row. */
  attachmentReplyAnchors?: AttachmentReplyAnchors;
  /** Position of a row's event in the loaded timeline, for the unread divider. */
  getAbsoluteIndex?: (index: number) => number | undefined;
  readUptoAbsoluteIndex?: number;
  threadUnreadId?: string;
  /** A row that starts a group whatever is above it: a fork's first own row, under its divider. */
  groupStartIndex?: number;
  /**
   * A row that renders as a quiet marker line, such as a thread's title: no message between a
   * message and a reply to it, so the reply's quote looks past it.
   */
  isQuietMarker?: (event: MatrixEvent) => boolean;
  /** Of the quiet marker rows, those that show beside others (`quietRunIndexes`). */
  joinsQuietRun?: (event: MatrixEvent) => boolean;
  getDatedRowBeforeWindow?: () => MatrixEvent | undefined;
  /** Put a date over the first day, even if the room only has one day of messages. */
  showFirstDate?: boolean;
};

type AuthorOptions = Pick<FoldOptions, 'groupStartIndex' | 'breaksAuthorGroup' | 'hasContentAfter'>;

const authorGroupRow = (index: number, event: MatrixEvent, hasRow: boolean, o: AuthorOptions) => {
  const canGroup = hasRow && !o.breaksAuthorGroup?.(event);
  const insertsAfter = hasRow && !!o.hasContentAfter?.(event);
  return {
    index,
    event,
    insertsAfter,
    joinsPrevious: canGroup && index !== o.groupStartIndex,
    joinsNext: canGroup && !insertsAfter,
  };
};
type AuthorRow = ReturnType<typeof authorGroupRow>;
const joinsAuthorGroup = (
  above: AuthorRow | undefined,
  row: AuthorRow,
  continuesAfterMetadata?: ThreadAuthorContinuation
) =>
  row.joinsPrevious &&
  ((!!above?.joinsNext && continuesGroup(above.event, row.event)) ||
    !!continuesAfterMetadata?.(row.index, row.event));

/** Both rows must be messages; callers pass no predecessor at a fold or rowless event. */
export const continuesTimelineAuthor = (
  above: Pick<AuthorRow, 'index' | 'event'> | undefined,
  event: MatrixEvent,
  index: number,
  opts: AuthorOptions & Pick<FoldOptions, 'continuesAfterMetadata'>
): boolean => {
  const row = authorGroupRow(index, event, true, opts);
  return (
    row.joinsPrevious &&
    joinsAuthorGroup(
      above && authorGroupRow(above.index, above.event, true, opts),
      row,
      opts.continuesAfterMetadata
    )
  );
};

/**
 * Walks the rows of a virtual window in order and decides, for each, whether it groups with the
 * row above it, whether a date or unread divider goes above it, and which reply needs no quote
 * there. The walk starts at the last row with output above the window, so a row looks the same
 * whether or not the rows above it are mounted. An event without a row (an edit,
 * a reaction, or an event of a type the timeline draws nothing for) counts as the row above (it
 * ends a group) but renders nothing, so a day change or the read marker at it shows above the
 * next row with output instead, and a reply quote looks past it, as past a quiet marker row.
 *
 * Quiet marker rows with no other row between them, and no divider or group start above one of
 * them, show as one row: the run's first marker shows them all side by side. A run that crosses an
 * edge of the window is read from the loaded rows past it, so a row shows or folds the same
 * wherever the window starts or ends.
 *
 * A closed break does not join an author group or reply run. Membership breaks leave the date
 * divider to the next row; silent audit breaks can display the date themselves. The unread
 * divider only goes above an eligible break.
 */
export const foldTimelineRowContexts = ({
  indexes,
  getEvent,
  getRow = timelineRow,
  hasContentAfter = () => false,
  breaksAuthorGroup,
  continuesAfterMetadata,
  countAttachments = () => 0,
  attachmentReplyAnchors,
  getAbsoluteIndex,
  readUptoAbsoluteIndex,
  threadUnreadId,
  groupStartIndex,
  isQuietMarker: readsAsQuietMarker = () => false,
  joinsQuietRun = () => true,
  getDatedRowBeforeWindow,
  showFirstDate = false,
}: FoldOptions): Map<number, TimelineRowContext> => {
  const contexts = new Map<number, TimelineRowContext>();
  const firstIndex = indexes[0];
  const windowLastIndex = indexes.at(-1);
  if (firstIndex === undefined || windowLastIndex === undefined) return contexts;
  const quietMarkers = new Map<MatrixEvent, boolean>();
  const isQuietMarker = (event: MatrixEvent): boolean => {
    let quiet = quietMarkers.get(event);
    if (quiet === undefined) {
      quiet = readsAsQuietMarker(event);
      quietMarkers.set(event, quiet);
    }
    return quiet;
  };
  const runMarkers = new Map<MatrixEvent, boolean>();
  const isRunMarker = (event: MatrixEvent): boolean => {
    let joins = runMarkers.get(event);
    if (joins === undefined) {
      joins = isQuietMarker(event) && joinsQuietRun(event);
      runMarkers.set(event, joins);
    }
    return joins;
  };
  const previousDatedRow = (index: number) =>
    previousTimelineRow(getEvent, index, getRow, rowOwnsDate)?.event ?? getDatedRowBeforeWindow?.();
  // The last row with output above the window, above the run of markers the window starts in,
  // and above a closed fold's break right over the window, which keeps that row as the row above
  // the next. Without one (-1), the row before these rows stands for it: a read marker above that
  // row puts no unread divider over the first row here.
  const seed = previousTimelineRow(
    getEvent,
    firstIndex,
    getRow,
    (row, event) => rowOwnsDate(row) && !isRunMarker(event)
  );
  const before = seed?.index ?? -1;
  // The window's last row, or the last marker of the run it ends in.
  let lastIndex = windowLastIndex;
  for (let next = windowLastIndex + 1; ; next += 1) {
    const event = getEvent(next);
    if (!event) break;
    if (!showsRow(getRow(event))) continue;
    if (!isRunMarker(event)) break;
    lastIndex = next;
  }
  const absoluteIndexAt = (index: number, fold: FoldBreakRow | undefined) =>
    !fold || fold.unread ? getAbsoluteIndex?.(index) : undefined;
  let lastRowAbsoluteIndex = absoluteIndexAt(before, seed?.row.fold);
  const unreadAt = (event: MatrixEvent, absoluteIndex: number | undefined) =>
    event.getId() === threadUnreadId ||
    shouldRenderUnreadDividerAt({
      readUptoAbsoluteIndex,
      eventAbsoluteIndex: absoluteIndex,
      prevRenderedEventAbsoluteIndex: lastRowAbsoluteIndex,
    });
  // A dated audit can seed the day without standing at an unread position. Seed unread from
  // the nearest earlier row with a position; the walk below replays any rows after `before`.
  if (getAbsoluteIndex) {
    for (let i = before; i >= 0 && lastRowAbsoluteIndex === undefined;) {
      const prior = previousTimelineRow(getEvent, i, getRow, rowOwnsUnread);
      i = prior?.index ?? -1;
      lastRowAbsoluteIndex = absoluteIndexAt(i, prior?.row.fold);
    }
  }
  let above: MatrixEvent | undefined;
  let dayChanged = false;
  let dateAbove = showFirstDate ? previousDatedRow(Math.max(before, 0)) : undefined;
  let replyRun = primeReplyRun(
    getEvent,
    before,
    getRow,
    isQuietMarker,
    hasContentAfter,
    attachmentReplyAnchors
  );
  let quietRun: number[] = [];
  const endQuietRun = () => {
    const [shownIndex, ...folded] = quietRun;
    const shown = shownIndex === undefined ? undefined : contexts.get(shownIndex);
    if (shown && folded.length > 0) {
      shown.quietRunIndexes = folded;
      folded.forEach((index) => {
        const context = contexts.get(index);
        if (context) context.inQuietRun = true;
      });
    }
    quietRun = [];
  };

  const authorOptions = { breaksAuthorGroup, groupStartIndex, hasContentAfter };
  let authorAbove: AuthorRow | undefined;

  // Read past the window edges, but ignore the unread line. It repeats the author heading
  // without changing which previews open automatically.
  const hasAttachmentNeighbor = (start: AuthorRow, step: -1 | 1): boolean => {
    let current = start;
    for (let index = start.index + step; index >= 0; index += step) {
      const event = getEvent(index);
      if (!event) break;
      const { id, skipsContext, rowless, fold } = getRow(event);
      if (!id || skipsContext) continue;
      const next = authorGroupRow(index, event, !fold && !rowless, authorOptions);
      if (!(step < 0 ? joinsAuthorGroup(next, current) : joinsAuthorGroup(current, next))) break;
      if (countAttachments(event) > 0) return true;
      current = next;
    }
    return false;
  };

  for (let index = Math.max(before, 0); index <= lastIndex; index += 1) {
    const seeded = index === seed?.index ? seed : undefined;
    const event = seeded?.event ?? getEvent(index);
    if (!event) continue;
    const facts = seeded?.row ?? getRow(event);
    const { id, skipsContext, rowless, fold } = facts;
    if (!id || skipsContext) continue;
    const absoluteIndex = absoluteIndexAt(index, fold);
    if (fold) {
      endQuietRun();
      if (fold.dated && !showFirstDate) dateAbove ??= previousDatedRow(index);
      contexts.set(index, {
        collapse: false,
        dayDivider: !!fold.dated && startsTimelineDay(event, dateAbove, showFirstDate),
        unreadDivider: rowOwnsUnread(facts) && unreadAt(event, absoluteIndex),
      });
      if (absoluteIndex !== undefined) lastRowAbsoluteIndex = absoluteIndex;
      if (fold.dated) {
        dateAbove = event;
        above = event;
        dayChanged = false;
      } else above ??= event;
      authorAbove = undefined;
      replyRun = { rowId: fold.replyAnchorId };
    } else {
      if (above && !inSameDay(above.getTs(), event.getTs())) dayChanged = true;
      const hasRow = !rowless;
      const row = authorGroupRow(index, event, hasRow, authorOptions);
      const groupsWithAbove =
        !dayChanged && joinsAuthorGroup(authorAbove, row, continuesAfterMetadata);
      const unreadDivider = rowOwnsUnread(facts) && unreadAt(event, absoluteIndex);
      const context: TimelineRowContext = {
        collapse: groupsWithAbove && !unreadDivider,
        replyAboveId: hasRow ? replyAboveId(replyRun, event, attachmentReplyAnchors) : undefined,
        dayDivider:
          hasRow && (showFirstDate ? startsTimelineDay(event, dateAbove, true) : dayChanged),
        unreadDivider,
      };
      contexts.set(index, context);
      if (hasRow) {
        const count = countAttachments(event);
        if (
          count > 0 &&
          (count > 1 || hasAttachmentNeighbor(row, -1) || hasAttachmentNeighbor(row, 1))
        ) {
          context.multiAttachmentGroup = true;
        }
        dateAbove = event;
        const marker = isRunMarker(event);
        const joinsRun =
          marker &&
          quietRun.length > 0 &&
          !context.dayDivider &&
          !unreadDivider &&
          index !== groupStartIndex;
        if (!joinsRun) endQuietRun();
        if (marker) quietRun.push(index);
        dayChanged = false;
        if (absoluteIndex !== undefined) lastRowAbsoluteIndex = absoluteIndex;
        if (row.insertsAfter) {
          endQuietRun();
          replyRun = {};
        } else {
          replyRun = isQuietMarker(event)
            ? passMarker(replyRun, event)
            : continueReplyRun(replyRun, event, attachmentReplyAnchors);
        }
      }
      above = event;
      authorAbove = row;
    }
  }
  endQuietRun();
  return contexts;
};

/** Pinned selections can add sparse rows to the window; do not walk the gaps between runs. */
export const foldMountedTimelineRowContexts = (
  options: FoldOptions
): Map<number, TimelineRowContext> => {
  const { indexes } = options;
  const contexts = new Map<number, TimelineRowContext>();
  let start = 0;
  for (let i = 1; i <= indexes.length; i += 1) {
    if (i < indexes.length && indexes[i] === indexes[i - 1]! + 1) continue;
    if (start === 0 && i === indexes.length) return foldTimelineRowContexts(options);
    const run = indexes.slice(start, i);
    const folded = foldTimelineRowContexts({ ...options, indexes: run });
    for (const index of run) {
      const context = folded.get(index);
      if (context) contexts.set(index, context);
    }
    start = i;
  }
  return contexts;
};
