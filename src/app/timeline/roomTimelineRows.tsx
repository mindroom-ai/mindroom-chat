import {
  memo,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type MutableRefObject,
  type ReactNode,
  type Ref,
} from 'react';
import { InlineCanvasPlacementContext } from '../messages/canvas/inlineCanvasPlacement';
import { countTimelineAttachments, visibleSendAttachments } from './timelineAttachmentCount';
import { historicalActivityBoundary, historicalActivityText } from '../plugins/historicalActivity';
import {
  InlineSecretRequestsContext,
  SecretRequestRowScopeContext,
  type SecretRequestRowScope,
} from '../messages/inlineSecretRequests';
import { useTranslation } from 'react-i18next';
import dayjs from 'dayjs';
import { RelationType, type EventTimelineSet, type MatrixEvent } from 'matrix-js-sdk';
import type { VirtualItem } from '@tanstack/react-virtual';
import { RoomDayDivider } from './RoomTimeline.css';
import * as dividerCss from './TimelineDisclosure.css';
import { getEventReactions } from '../matrix/room';
import { today, timeDayMonthYear, yesterday } from '../lib/time';
import { localDigits } from '../lib/localDigits';
import { ChronologicalRoom } from '../messages/layout/chronologicalRoom';
import { settingsAtom } from '../preferences/settings';
import { useSettingValue } from '../preferences/useSettingValue';
import { VirtualTile } from '../ui/VirtualTile';
import { RowInteractionScope, type BeginRowInteraction } from '../ui/rowInteraction';
import { MessageRowBoundary } from '../messages/content/MessageRowBoundary';
import type {
  TimelineEventRenderer,
  TimelineMessageData,
  TimelineMessageRow,
} from './message-rendering/types';
import type { RowEventCapture } from './message-rendering/useDecryptionRepaint';
import { hasThreadReplies } from './message-rendering/useTimelineMessageFeature';
import type { ThreadRecord } from '../event-store/threads/types';
import { memberTimelineSet } from '../event-store/timeline/attachmentSendPresentation';
import type { AttachmentSendRows } from './attachmentSendRows';
import type { TimelineEventEntry } from '../event-store/timeline/roomTimelineEvents';
import { getRoomRowEntries } from './roomTimelineClassicRows';
import type { RoomTimelineFocusItem } from './roomFocusScrollController';
import {
  captureTimelineRows,
  type RecalibrateFilterOpts,
  type Timeline,
  type TimelineRange,
} from '../event-store/timeline/timelinePagination';
import {
  DAY_DIVIDER_ESTIMATE_PX,
  estimateRoomRowHeight,
  estimateThreadRowHeight,
  type MessageRowEstimateOptions,
} from './timelineRowEstimate';
import { projectTimelineReply, type TimelineReplyPolicy } from './timelineReply';
import {
  continuesTimelineAuthor,
  foldMountedTimelineRowContexts,
  genuineReplyEventId,
  omitsEmptyTimelineTile,
  previousTimelineRow,
  rowOwnsDate,
  rowOwnsUnread,
  startsTimelineDay,
  timelineRow,
  type ThreadAuthorContinuation,
} from './timelineRowFold';
import type { ThreadTurnFold, ThreadTurnFoldView } from './threadTurnFolds';
import { TurnBreak } from './TurnBreak';
import {
  heldFoldHeight,
  type FoldSpan,
  type QuietUpdateFold,
  type RenderedRoomRows,
  type MembershipFold,
  type MembershipFoldView,
  type SilentRunFold,
} from './membershipFolds';
import { SilentRunBreak } from './SilentRunAuditCard';
import { ThreadActivityBreak } from './ThreadActivityBreak';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { isSilentScheduledEvent } from '../matrix/protocol/silentScheduleRun';
import { MembershipBreak } from './MembershipBreak';

/**
 * The rows of the room timeline: which events the room shows, what each row is priced at until it
 * is measured, and the tiles the virtual list mounts, with their date and unread dividers.
 */

const NEVER_HIDDEN = () => false;

/**
 * The room's rows: the room timeline's own, plus in the classic view the thread replies, those its
 * threads hold and those its history pages brought, from the start of the history it holds.
 */
export const useRoomRowEntries = (filterOpts: RecalibrateFilterOpts, timeline: Timeline) => {
  const trustVersion = useAgentTrustVersion(filterOpts.room.roomId);
  return useMemo(() => {
    void trustVersion; // A silent wake can enter or leave the visible rows when trust changes.
    const entries = getRoomRowEntries(timeline.linkedTimelines, filterOpts);
    const renderableEvents = entries.renderableEventEntries.map(({ event }) => event);
    return {
      ...entries,
      renderableEvents,
      anchorRows: captureTimelineRows(renderableEvents, timeline),
    };
  }, [filterOpts, timeline, trustVersion]);
};

/**
 * Rows are priced by their content until measured (timelineRowEstimate). The Compact layout
 * prices room rows at one height, and a row the window does not know takes the comfortable one.
 */
const ROOM_ROW_ESTIMATE_PX = { compact: 96, comfortable: 68 } as const;
/**
 * Added to content-based room estimates, which are whole pixels and often exact. virtual-core
 * records a measured size only when it differs from the estimate, and the automatic fill reveals
 * the rows only once every mounted row is recorded; a row of zero estimated height would not
 * even mount to be measured.
 */
const ROOM_ROW_UNMEASURED_PX = 0.5;
const THREAD_ONE_LINE_ESTIMATE_PX = { compact: 28, comfortable: 30 } as const;
const UNREAD_DIVIDER_ESTIMATE_PX = 34;
const estimateDayDivider = (
  event: MatrixEvent,
  above: MatrixEvent | undefined,
  chronologicalRoom = false
) =>
  startsTimelineDay(event, above, chronologicalRoom)
    ? DAY_DIVIDER_ESTIMATE_PX - (chronologicalRoom ? 8 : 0)
    : 0;
/**
 * The virtual list's row sizes and keys for this render. Room indexes follow the leading room
 * intro or leading pins, when present, then count from the window's first row. Estimates read the newest rows
 * and window through refs so a widened window is priced consistently with the rows laid out.
 */
export const THREAD_LOAD_OLDER_KEY = '__thread_load_older__';
const THREAD_LOAD_OLDER_ESTIMATE_PX = 40;
export const ROOM_INTRO_KEY = '__room_intro__';
// Approximate height of the room intro; replaced by measurement for intros and leading pins.
const ROOM_LEADING_ESTIMATE_PX = 120 + ROOM_ROW_UNMEASURED_PX;

type SharedRowSizingOptions = Omit<
  MessageRowEstimateOptions,
  'compact' | 'manualExpanded' | 'hasInlinePastes' | 'timelineSet'
> & {
  compactLayout: boolean;
  disclosureMinPx?: number;
  isHiddenForContext?: (event: MatrixEvent) => boolean;
  manualExpansionState?: ReadonlyMap<string, boolean>;
  replyPolicy: TimelineReplyPolicy;
  /** Rows that show nothing: priced as nothing, like the size they then get. */
  hiddenIds?: ReadonlySet<string>;
};

export type RoomRowSizingOptions = SharedRowSizingOptions & {
  readHistoricalActivity?: TimelineMessageData['readHistoricalActivity'];
  chronologicalRoom?: boolean;
  hasContentAfter?: (event: MatrixEvent) => boolean;
  showThreadRepliesInRoom?: boolean;
  /** Whether index 0 of the room virtualizer holds the intro or leading pins. */
  hasRoomLeadingTile?: boolean;
  roomWindowRows?: readonly MatrixEvent[];
  windowStart?: number;
  roomRowsRef: MutableRefObject<MatrixEvent[]>;
  activeRangeRef?: MutableRefObject<TimelineRange>;
  threadRecordMapRef?: MutableRefObject<ReadonlyMap<string, ThreadRecord>>;
  /** The room's folded membership runs, read through refs as the rows are. */
  membershipFoldsRef?: MutableRefObject<MembershipFoldView>;
  /** The room's list as it last rendered (`useMembershipFoldRowSizes`). */
  renderedRoomRowsRef?: MutableRefObject<RenderedRoomRows>;
  timelineSet?: EventTimelineSet;
};

export type ThreadRowSizingOptions = SharedRowSizingOptions & {
  threadEvents: readonly MatrixEvent[];
  threadUnreadId?: string;
  /** -1 is a leading tile; other indices put the control after that event. */
  threadLoadOlderAt?: number;
  /** The open thread's folded turns: a break adds its height to its row, which it alone fills. */
  turnFolds?: ThreadTurnFoldView;
  silentRuns?: MembershipFoldView;
  getRowTimelineSet?: (event: MatrixEvent) => EventTimelineSet | undefined;
  continuesAfterMetadata?: ThreadAuthorContinuation;
  groupStartIndex?: number;
};

export type TimelineRowSizing = {
  estimateSize: (index?: number) => number;
  getItemKey: (index: number) => string | number;
};

const INLINE_PASTE_ESTIMATE_PX = 155;
const disclosureMin = (o: SharedRowSizingOptions) =>
  o.disclosureMinPx ?? (o.coarsePointer ? dividerCss.disclosure.touch : dividerCss.disclosure.fine);
const isMessageHidden = (o: SharedRowSizingOptions) => (event: MatrixEvent, id: string) =>
  !!o.hiddenIds?.has(id) || !!o.isHiddenForContext?.(event);

const sharedEstimateOptions = (o: SharedRowSizingOptions) => ({
  wrapChars: o.wrapChars,
  foldedBodyPx: o.foldedBodyPx,
  readingLayout: o.readingLayout,
  coarsePointer: o.coarsePointer,
  showToolCalls: o.showToolCalls,
  longTextCacheOwner: o.longTextCacheOwner,
  urlPreviewCacheOwner: o.urlPreviewCacheOwner,
  matchMessageLink: o.matchMessageLink,
});

const rowContentSizing = (
  o: SharedRowSizingOptions,
  id: string,
  timelineSet: EventTimelineSet | undefined,
  priceCaption = true
) => {
  const { attachmentSends, pasteAttachments } = o.replyPolicy;
  const send = attachmentSends?.byAnchor.get(id);
  const caption = send?.caption;
  const captionId = caption?.getId() ?? id;
  const pastes = pasteAttachments?.byCaption.get(captionId);
  let attachmentCaption: MessageRowEstimateOptions['attachmentCaption'];
  let anchorSet = timelineSet;
  if (priceCaption && send && caption && caption !== send.anchor) {
    const setFor = (event: MatrixEvent) =>
      timelineSet?.room ? memberTimelineSet(timelineSet.room, event, timelineSet) : timelineSet;
    // Keep a single media allowance, but not for a file already drawn inline in the caption.
    const file = visibleSendAttachments(send, pasteAttachments)[0];
    attachmentCaption = {
      event: caption,
      timelineSet: setFor(caption),
      file: file && { event: file, timelineSet: setFor(file) },
    };
    anchorSet = setFor(send.anchor);
  }
  return {
    pastePx: (pastes?.size ?? 0) * INLINE_PASTE_ESTIMATE_PX,
    contentOpts: {
      timelineSet: anchorSet,
      manualExpanded: o.manualExpansionState?.get(captionId),
      hasInlinePastes: !!pastes,
      attachmentCaption,
    },
  };
};

// Sizing uses just the local predecessor, not the mounted reply-run walk.
const localReplyAbove = (
  prior: { event: MatrixEvent; row: ReturnType<typeof timelineRow> } | undefined,
  hasContentAfter?: RoomRowSizingOptions['hasContentAfter']
) => {
  if (!prior) return undefined;
  const { event, row } = prior;
  if (row.fold) return row.fold.replyAnchorId;
  return row.hasMessage && !hasContentAfter?.(event) ? row.id : undefined;
};

export const roomTimelineRowSizing = (o: RoomRowSizingOptions): TimelineRowSizing => {
  const leadingOffset = o.hasRoomLeadingTile ? 1 : 0;
  const estimateOpts = {
    ...sharedEstimateOptions(o),
    chronologicalRoom: o.chronologicalRoom,
  };
  const getEvent = (index: number) => o.roomRowsRef.current[index];
  const isHidden = isMessageHidden(o);
  const getRow = (event: MatrixEvent) =>
    timelineRow(event, {
      membershipFolds: o.membershipFoldsRef?.current,
      isMessageHidden: isHidden,
    });
  const authorOptions = {
    breaksAuthorGroup: historicalActivityBoundary(o.readHistoricalActivity),
    hasContentAfter: o.hasContentAfter,
  };
  const estimateSize = (index?: number): number => {
    if (leadingOffset && index === 0) return ROOM_LEADING_ESTIMATE_PX;
    const windowStart = o.activeRangeRef?.current.start ?? 0;
    const position = index === undefined ? undefined : windowStart + index - leadingOffset;
    const event = position === undefined ? undefined : getEvent(position);
    if (!event || position === undefined) {
      return o.compactLayout
        ? ROOM_ROW_ESTIMATE_PX.compact
        : ROOM_ROW_ESTIMATE_PX.comfortable + ROOM_ROW_UNMEASURED_PX;
    }
    const row = getRow(event);
    const { id, membership, membershipDisclosure, quiet, silent, hasMessage } = row;
    const dayPx = () =>
      estimateDayDivider(
        event,
        previousTimelineRow(getEvent, position, getRow, rowOwnsDate)?.event,
        o.chronologicalRoom
      );
    if (membership?.open === false) {
      const heldPx = o.renderedRoomRowsRef
        ? heldFoldHeight(o.renderedRoomRowsRef.current.sizes, membership.fold)
        : 0;
      if (heldPx > 0) return heldPx;
      return disclosureMin(o) + ROOM_ROW_UNMEASURED_PX + (row.fold?.dated ? dayPx() : 0);
    }
    if (o.hiddenIds?.has(id)) return 0;
    if (silent) return disclosureMin(o) * (quiet ? 2 : 1) + dayPx() + ROOM_ROW_UNMEASURED_PX;
    if (!hasMessage) return ROOM_ROW_UNMEASURED_PX;
    const { pastePx, contentOpts } = rowContentSizing(o, id, o.timelineSet, !o.compactLayout);
    const extraPx =
      (membershipDisclosure || quiet ? disclosureMin(o) : 0) +
      pastePx +
      (o.chronologicalRoom ? dayPx() : 0);
    const historicalActivityBody = historicalActivityText(o.readHistoricalActivity?.(event));
    if (o.compactLayout && !historicalActivityBody) return ROOM_ROW_ESTIMATE_PX.compact + extraPx;
    // Only date context may reach back before the room's active slice.
    const prior = previousTimelineRow(getEvent, position, getRow, undefined, windowStart);
    const collapse = continuesTimelineAuthor(
      prior?.row.hasMessage ? prior : undefined,
      event,
      position,
      authorOptions
    );
    const threadBadge =
      !o.showThreadRepliesInRoom && hasThreadReplies(o.threadRecordMapRef?.current.get(id));
    const reply = projectTimelineReply(
      event,
      localReplyAbove(prior, o.hasContentAfter),
      o.replyPolicy
    );
    const bodyPx = estimateRoomRowHeight(event, reply, {
      historicalActivityBody,
      collapse,
      ...estimateOpts,
      ...contentOpts,
      threadBadge,
    });
    const rowDayPx =
      !o.chronologicalRoom && bodyPx > 0 && event.getStateKey() === undefined && prior
        ? estimateDayDivider(
            event,
            rowOwnsDate(prior.row)
              ? prior.event
              : (previousTimelineRow(getEvent, prior.index, getRow, rowOwnsDate, windowStart)
                  ?.event ?? prior.event)
          )
        : 0;
    return bodyPx + ROOM_ROW_UNMEASURED_PX + extraPx + rowDayPx;
  };
  const getItemKey = (index: number): string | number => {
    if (leadingOffset && index === 0) return ROOM_INTRO_KEY;
    const rowIndex = index - leadingOffset;
    return o.roomWindowRows?.[rowIndex]?.getId() ?? (o.windowStart ?? 0) + rowIndex;
  };
  return { estimateSize, getItemKey };
};

export const threadTimelineRowSizing = (o: ThreadRowSizingOptions): TimelineRowSizing => {
  const leadingOffset = o.threadLoadOlderAt === -1 ? 1 : 0;
  const estimateOpts = {
    ...sharedEstimateOptions(o),
    compact: o.compactLayout,
    compactRhythm: true,
  };
  const projection = {
    turnFolds: o.turnFolds,
    membershipFolds: o.silentRuns,
    isMessageHidden: isMessageHidden(o),
  };
  const getEvent = (index: number) => o.threadEvents[index];
  const getRow = (event: MatrixEvent) => timelineRow(event, projection);
  const scheduledPlacement = { turnFolds: o.turnFolds, getRow };
  const authorOptions = {
    breaksAuthorGroup: o.replyPolicy.isScheduledPromptRow,
    continuesAfterMetadata: o.continuesAfterMetadata,
    groupStartIndex: o.groupStartIndex,
  };
  const estimateSize = (index?: number): number => {
    if (leadingOffset && index === 0) return THREAD_LOAD_OLDER_ESTIMATE_PX;
    const eventIndex = index === undefined ? undefined : index - leadingOffset;
    const event = eventIndex === undefined ? undefined : getEvent(eventIndex);
    if (eventIndex === undefined || !event) {
      return o.compactLayout
        ? THREAD_ONE_LINE_ESTIMATE_PX.compact
        : THREAD_ONE_LINE_ESTIMATE_PX.comfortable;
    }
    const row = getRow(event);
    const { id, turn, silent, hasMessage } = row;
    const tilePx =
      (Number(!!turn) + Number(!!silent)) * disclosureMin(o) +
      (eventIndex === o.threadLoadOlderAt ? THREAD_LOAD_OLDER_ESTIMATE_PX : 0);
    const prior = hasMessage ? previousTimelineRow(getEvent, eventIndex, getRow) : undefined;
    // Cold messages use the nearest predecessor; dated disclosures need the exact date context.
    const dayPx = rowOwnsDate(row)
      ? estimateDayDivider(
          event,
          !hasMessage || (turn?.fold.scheduled && prior && !rowOwnsDate(prior.row))
            ? previousTimelineRow(getEvent, prior?.index ?? eventIndex, getRow, rowOwnsDate)?.event
            : prior?.event
        )
      : 0;
    const unread = rowOwnsUnread(row) && id === o.threadUnreadId;
    const chromePx = tilePx + dayPx + (unread ? UNREAD_DIVIDER_ESTIMATE_PX : 0);
    if (!hasMessage) return chromePx;
    const { pastePx, contentOpts } = rowContentSizing(o, id, o.getRowTimelineSet?.(event));
    const collapse =
      !unread &&
      !dayPx &&
      continuesTimelineAuthor(
        prior?.row.hasMessage ? prior : undefined,
        event,
        eventIndex,
        authorOptions
      );
    const reply = projectTimelineReply(
      event,
      localReplyAbove(prior),
      o.replyPolicy,
      scheduledPlacement
    );
    return (
      chromePx +
      pastePx +
      estimateThreadRowHeight(event, reply, {
        ...estimateOpts,
        ...contentOpts,
        collapse,
      })
    );
  };
  const getItemKey = (index: number): string | number => {
    if (leadingOffset && index === 0) return THREAD_LOAD_OLDER_KEY;
    const eventIndex = index - leadingOffset;
    return getEvent(eventIndex)?.getId() ?? eventIndex;
  };
  return { estimateSize, getItemKey };
};

/** A date or unread separator, using the same pill without a disclosure button. */
function DividerLabel({
  label,
  className,
  separatorRef,
}: {
  label: string;
  className: string;
  separatorRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div ref={separatorRef} role="separator" aria-label={label} className={className}>
      <span className={dividerCss.Capsule}>{label}</span>
    </div>
  );
}

function DayDivider({ ts }: { ts: number }) {
  const { t, i18n } = useTranslation();
  const chronological = useContext(ChronologicalRoom);
  const format = useSettingValue(settingsAtom, 'dateFormatString');
  let label = timeDayMonthYear(ts, i18n.language);
  if (today(ts)) label = t('mindroomUi.threads.mindroomRoomTimeline.today');
  else if (yesterday(ts)) label = t('mindroomUi.threads.mindroomRoomTimeline.yesterday');
  else if (chronological) {
    // Dividers must identify the calendar date, not just the weekday or time.
    const tokens = format.replace(/\[[^\]]*\]/g, ' ');
    if (tokens.includes('D') && tokens.includes('M') && /YYYY|(?<!Y)YY(?!Y)/.test(tokens)) {
      label = localDigits(dayjs(ts).format(format), i18n.language);
    }
  }
  return <DividerLabel label={label} className={RoomDayDivider} />;
}

/** The "New messages" line above the first row the reader has not read. */
function UnreadDivider({ separatorRef }: { separatorRef: Ref<HTMLDivElement> }) {
  const { t } = useTranslation();
  return (
    <DividerLabel
      className={dividerCss.UnreadSeparator}
      separatorRef={separatorRef}
      label={t('mindroomUi.threads.mindroomRoomTimeline.newMessages')}
    />
  );
}

/** A caption replaces the file content, not anything else attached to its timeline row. */
export const pasteFileOwnsRow =
  (context: {
    pinnedIds: ReadonlySet<string>;
    forksByPoint: ReadonlyMap<string, unknown>;
    threadBadges?: ReadonlyMap<string, ThreadRecord>;
    timelineSetFor: (event: MatrixEvent) => Pick<EventTimelineSet, 'relations'> | undefined;
  }) =>
  (id: string, file: MatrixEvent, caption: MatrixEvent): boolean => {
    const reply = genuineReplyEventId(file);
    const relation = file.getRelation();
    if (
      context.pinnedIds.has(id) ||
      context.forksByPoint.has(id) ||
      hasThreadReplies(context.threadBadges?.get(id)) ||
      (reply !== undefined && reply !== genuineReplyEventId(caption)) ||
      (relation &&
        (relation.rel_type !== RelationType.Thread || relation.event_id !== caption.threadRootId))
    )
      return true;

    // A missing relation index does not tell us the row has no reactions.
    const timelineSet = context.timelineSetFor(file);
    return !timelineSet?.relations || !!getEventReactions(timelineSet, id)?.getRelations().length;
  };

const ROW_HIDING_PLANS = [
  'approvalTimeline',
  'voiceTranscripts',
  'pasteAttachments',
  'attachmentSends',
  'modelChanges',
  'replyCards',
  'workflowRunShelves',
  'pluginGroups',
] as const;

type RowHidingPlan = (typeof ROW_HIDING_PLANS)[number];
type HiddenRowIds = { hiddenEventIds: ReadonlySet<string> };
type RowHidingData = Partial<Record<RowHidingPlan, HiddenRowIds>> & {
  approvalTimeline: HiddenRowIds;
  attachmentSends?: HiddenRowIds & Pick<AttachmentSendRows, 'byAnchor'>;
};

const planCanHideRow = (plan: RowHidingPlan, data: RowHidingData, id: string) =>
  plan !== 'pasteAttachments' || !data.attachmentSends?.byAnchor.has(id);

/** Sizing needs the union; reuse the approval set when no other plan hides a row. */
export function plannedHiddenTimelineRowIds(data: RowHidingData): ReadonlySet<string> {
  const approvalIds = data.approvalTimeline.hiddenEventIds;
  let ids: Set<string> | undefined;
  for (const plan of ROW_HIDING_PLANS) {
    if (plan === 'approvalTimeline') continue;
    const hidden = data[plan]?.hiddenEventIds;
    if (!hidden?.size) continue;
    for (const id of hidden) {
      if (planCanHideRow(plan, data, id)) (ids ??= new Set(approvalIds)).add(id);
    }
  }
  return ids ?? approvalIds;
}

/** Message visibility before the caller applies summaries, secret cards, canvases or folds. */
export const isTimelineRowHidden = (
  event: MatrixEvent,
  {
    messageData,
    ignoredUsersSet,
    showHiddenEvents,
    isHiddenByPlugin = NEVER_HIDDEN,
  }: {
    messageData: RowHidingData;
    ignoredUsersSet: ReadonlySet<string>;
    showHiddenEvents: boolean;
    isHiddenByPlugin?: (event: MatrixEvent) => boolean;
  }
): boolean => {
  const id = event.getId() ?? '';
  for (const plan of ROW_HIDING_PLANS) {
    if (messageData[plan]?.hiddenEventIds.has(id) && planCanHideRow(plan, messageData, id))
      return true;
  }
  const sender = event.getSender();
  if (sender && ignoredUsersSet.has(sender)) return true;
  if (event.isRedacted() && !showHiddenEvents) return true;
  return isHiddenByPlugin(event);
};

type TimelineRowContentProps = {
  tileKey: VirtualItem['key'];
  beginRowInteraction?: BeginRowInteraction;
  eventId: string;
  roomRowIndex: number | undefined;
  row: TimelineMessageRow | undefined;
  localDay: string;
  dayDividerTs: number | undefined;
  unreadDivider: boolean | undefined;
  unreadMarkerRef: Ref<HTMLDivElement>;
  messageData: TimelineMessageData;
  renderEvent: TimelineEventRenderer;
  rowDataRevision?: unknown;
  captureRowEvents?: RowEventCapture;
  liveExpansionCandidate?: boolean;
  turnBreakFold: ThreadTurnFold | undefined;
  turnBreakOpen: boolean | undefined;
  onToggleTurnFold: ((fold: ThreadTurnFold) => void) | undefined;
  silentRunFold: SilentRunFold | undefined;
  silentRunViewerId?: string;
  activityRows?: { events: readonly MatrixEvent[]; timelineSet: EventTimelineSet };
  roomFold: MembershipFold | QuietUpdateFold | undefined;
  membershipFoldOpen: boolean | undefined;
  onToggleMembershipFold: ((fold: FoldSpan) => void) | undefined;
  forkDividerNode: ReactNode;
  forkingDividerNode: ReactNode;
  forkDraftPrefixClassName: string | undefined;
};

const sameRow = (a: TimelineMessageRow | undefined, b: TimelineMessageRow | undefined): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  const quiet = a.quietRun;
  const nextQuiet = b.quietRun;
  return (
    a.event === b.event &&
    a.eventId === b.eventId &&
    a.index === b.index &&
    a.timelineSet === b.timelineSet &&
    a.collapse === b.collapse &&
    a.multiAttachmentGroup === b.multiAttachmentGroup &&
    a.highlighted === b.highlighted &&
    a.reply?.eventId === b.reply?.eventId &&
    a.reply?.localTarget === b.reply?.localTarget &&
    quiet?.length === nextQuiet?.length &&
    // Run markers share the parent's timelineSet and never collapse or highlight.
    !quiet?.some((marker, index) => {
      const next = nextQuiet?.[index];
      return (
        marker.event !== next?.event ||
        marker.eventId !== next?.eventId ||
        marker.index !== next?.index
      );
    })
  );
};

function TimelineRowContent(p: TimelineRowContentProps) {
  const { row, turnBreakFold, roomFold, captureRowEvents, tileKey } = p;
  const chronologicalRoom = useContext(ChronologicalRoom);
  const [rowScope] = useState<SecretRequestRowScope>(() => ({ mounted: true }));
  useLayoutEffect(() => {
    rowScope.mounted = true;
    // React tears a deleted row down before its lines. Only a whole-row deletion detaches them.
    return () => {
      rowScope.mounted = false;
    };
  }, [rowScope]);
  const secretRequestPlan = useContext(InlineSecretRequestsContext);
  const plannedSecrets = secretRequestPlan.byReply.get(p.eventId);
  const canvasPlacement = useContext(InlineCanvasPlacementContext);
  const plannedCanvases = canvasPlacement?.byReply.get(p.eventId);
  useLayoutEffect(() => {
    if (plannedCanvases) canvasPlacement?.slots.reconcile(plannedCanvases.keys());
  }, [canvasPlacement, plannedCanvases, row, p.rowDataRevision, p.renderEvent]);
  useLayoutEffect(() => {
    if (plannedSecrets) {
      secretRequestPlan.drawn.reconcile(
        Array.from(plannedSecrets.values(), ({ eventId }) => eventId)
      );
    }
  }, [secretRequestPlan.drawn, plannedSecrets, row, p.rowDataRevision, p.renderEvent]);
  const dayDivider = p.dayDividerTs !== undefined && <DayDivider ts={p.dayDividerTs} />;
  const scheduledBreak = turnBreakFold?.scheduled;
  const activity = turnBreakFold?.activity;
  const firstActivity = activity?.items[0];
  const activitySourceId = firstActivity?.kind === 'pr' ? firstActivity.event.getId() : p.eventId;
  const roomQuiet = roomFold && 'count' in roomFold ? roomFold : undefined;
  const breakFold = roomQuiet ?? turnBreakFold;
  const breakOpen = roomQuiet ? p.membershipFoldOpen : p.turnBreakOpen;
  const quiet = !!(roomQuiet || turnBreakFold?.quiet);
  const quietClosed = quiet && !breakOpen;
  const threadDividers = (
    <>
      {p.forkDividerNode}
      {p.roomRowIndex === undefined && dayDivider}
      {p.unreadDivider && <UnreadDivider separatorRef={p.unreadMarkerRef} />}
    </>
  );
  const renderMessage = (message: TimelineMessageRow) => {
    const rendered = p.renderEvent(message, p.messageData);
    // A row waiting for its first decryption still owns its day in a chronological room.
    if (rendered === null) return chronologicalRoom ? dayDivider : null;
    return (
      <>
        {!scheduledBreak && threadDividers}
        {p.roomRowIndex !== undefined && dayDivider}
        {p.forkDraftPrefixClassName ? (
          <div className={p.forkDraftPrefixClassName} data-fork-draft-prefix="true">
            {rendered}
          </div>
        ) : (
          rendered
        )}
        {p.forkingDividerNode}
      </>
    );
  };
  // MessageRowBoundary calls render in its child, not while we build its JSX.
  const content = activity ? (
    <ThreadActivityBreak
      fold={activity}
      open={!!breakOpen}
      onToggle={() => p.onToggleTurnFold?.(turnBreakFold)}
      viewerId={p.silentRunViewerId}
      renderMessage={(event, receipt) => {
        const eventId = event.getId();
        const rows = p.activityRows;
        if (!eventId || !rows) return null;
        const message: TimelineMessageRow = {
          eventId,
          event,
          index: rows.events.indexOf(event),
          timelineSet: rows.timelineSet,
          collapse: receipt !== undefined,
          highlighted: false,
          reply: null,
        };
        // The activity break already exposes its anchor's event ID.
        const embeddedReceipt = receipt && { receipt, showEventId: eventId !== p.eventId };
        return (
          <MessageRowBoundary
            render={() => p.renderEvent(message, p.messageData, embeddedReceipt)}
          />
        );
      }}
    />
  ) : p.silentRunFold ? (
    <>
      {dayDivider}
      <SilentRunBreak runs={p.silentRunFold.runs} viewerId={p.silentRunViewerId} />
    </>
  ) : row ? (
    <MessageRowBoundary
      render={() =>
        captureRowEvents
          ? captureRowEvents.run(tileKey, () => renderMessage(row))
          : renderMessage(row)
      }
    />
  ) : (
    captureRowEvents?.run(tileKey, () => null)
  );
  return (
    <div
      data-room-row-index={p.roomRowIndex}
      data-message-id={activity ? p.eventId : undefined}
      data-thread-activity-anchor={activity ? activitySourceId : undefined}
    >
      {p.membershipFoldOpen === false && p.unreadDivider && (
        <UnreadDivider separatorRef={p.unreadMarkerRef} />
      )}
      {(activity || scheduledBreak || (quietClosed && p.roomRowIndex === undefined)) &&
        threadDividers}
      {p.roomRowIndex !== undefined && quietClosed && dayDivider}
      {!activity && breakFold ? (
        <TurnBreak
          count={breakFold.count}
          quiet={quiet}
          scheduled={scheduledBreak}
          open={!!breakOpen}
          onToggle={() =>
            roomQuiet
              ? p.onToggleMembershipFold?.(roomQuiet)
              : turnBreakFold && p.onToggleTurnFold?.(turnBreakFold)
          }
        />
      ) : roomFold && 'summary' in roomFold ? (
        <MembershipBreak
          summary={roomFold.summary}
          open={!!p.membershipFoldOpen}
          onToggle={() => p.onToggleMembershipFold?.(roomFold)}
        />
      ) : undefined}
      {scheduledBreak && !p.turnBreakOpen && p.forkingDividerNode}
      <RowInteractionScope begin={p.beginRowInteraction} rowKey={tileKey}>
        <SecretRequestRowScopeContext value={rowScope}>{content}</SecretRequestRowScopeContext>
      </RowInteractionScope>
    </div>
  );
}

const MemoizedTimelineRowContent = memo(TimelineRowContent, (prev, next) => {
  // The open thread's revision does not track its fork parents' encryption or relations.
  if (next.row && next.messageData.forkPrefixEventIds?.has(next.row.eventId)) return false;
  for (const key in next) {
    const prop = key as keyof TimelineRowContentProps;
    if (prop === 'row' ? !sameRow(prev.row, next.row) : !Object.is(prev[prop], next[prop]))
      return false;
  }
  return true;
});

/**
 * The tiles of the rows the virtual list mounts. A row groups with the one above it and gets its
 * date and unread dividers from the fold over the mounted window (timelineRowFold); rows the
 * thread's plans hide, replies a plugin hides, ignored senders and redactions take no place in
 * that walk. A fork's divider goes above the row it names, before that row's own dividers; a fork
 * draft's divider goes under the row it names. The first row of a thread fold draws its break;
 * a scheduled break also keeps its date and unread dividers. A room membership fold draws its
 * break under the unread divider when closed, or above its first row when open.
 */
export const renderTimelineTiles = (p: {
  virtualItems: VirtualItem[];
  threadId?: string;
  threadEvents?: MatrixEvent[];
  continuesAfterMetadata?: ThreadAuthorContinuation;
  threadLoadOlderNode?: ReactNode;
  threadLoadOlderAt?: number;
  /** When set in a room, index 0 holds the intro or leading pins. */
  roomIntroNode?: ReactNode;
  roomWindowRows?: MatrixEvent[];
  hiddenCanvasIds?: ReadonlySet<string>;
  /** Real state notices and view-only annotations that stay inside their owning tile. */
  renderAfterRoomRow?: (eventId: string) => ReactNode;
  hasContentAfterRoomRow?: (event: MatrixEvent) => boolean;
  roomRowEntries?: TimelineEventEntry[];
  windowStart?: number;
  readUptoAbsoluteIndex?: number;
  ignoredUsersSet: Set<string>;
  showHiddenEvents: boolean;
  timelineSet: EventTimelineSet;
  /** Edit relations for each row when they do not all belong to this timeline set. */
  getRowTimelineSet?: (event: MatrixEvent) => EventTimelineSet;
  focusItem: RoomTimelineFocusItem | undefined;
  messageData: TimelineMessageData;
  rowDataRevision?: unknown;
  captureRowEvents?: RowEventCapture;
  isLiveExpansionCandidate?: (eventId: string) => boolean;
  /** Whether a plugin's message renderer leaves the event without a row (pluginHiddenRows). */
  isHiddenByPlugin?: (event: MatrixEvent) => boolean;
  renderEvent: TimelineEventRenderer;
  /** Whether a row renders as a quiet marker line, which reply quotes look past. */
  isQuietMarkerRow: (
    event: MatrixEvent,
    data: TimelineMessageData,
    timelineSet: EventTimelineSet
  ) => boolean;
  /** Of those, whether it shows beside the quiet markers next to it, in one row. */
  joinsQuietMarkerRun?: (
    event: MatrixEvent,
    data: TimelineMessageData,
    timelineSet: EventTimelineSet
  ) => boolean;
  /** In a fork, the line between its parent's messages and its first row of its own (`index`). */
  forkDivider?: { index: number; node: ReactNode };
  /** In a fork draft, the line under its fork point (`index`), the last row it shows. */
  forkingDivider?: { index: number; node: ReactNode };
  /** In a fork draft, class styling each read-only parent context row above the fork divider. */
  forkDraftPrefixClassName?: string;
  showFirstDate?: boolean;
  /** The open thread's folded turns (`threadTurnFolds.ts`) and what their breaks do on a click. */
  turnFolds?: { view: ThreadTurnFoldView; toggle: (fold: ThreadTurnFold) => void };
  /** The room's folded membership runs (`membershipFolds.ts`) and what their breaks do on a click. */
  membershipFolds?: {
    view: MembershipFoldView;
    toggle: (fold: FoldSpan) => void;
  };
  silentRuns?: MembershipFoldView;
  /** Receives the "New messages" line, so the timeline knows when it is in view. */
  unreadMarkerRef?: Ref<HTMLDivElement>;
  threadUnreadId?: string;
  measureElement: (node: Element | null) => void;
  beginRowInteraction?: BeginRowInteraction;
}): ReactNode[] => {
  const { threadId, timelineSet, messageData, turnFolds, membershipFolds } = p;
  const now = new Date();
  const localDayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  const unreadMarkerRef = p.unreadMarkerRef ?? null;
  const leadingNode = threadId
    ? p.threadLoadOlderAt === -1
      ? p.threadLoadOlderNode
      : undefined
    : p.roomIntroNode;
  const leadingOffset = leadingNode ? 1 : 0;
  const getRowEvent = (index: number): MatrixEvent | undefined =>
    threadId ? p.threadEvents?.[index] : p.roomWindowRows?.[index];
  const turnView = turnFolds?.view;
  const projection = {
    turnFolds: turnView,
    membershipFolds: threadId ? p.silentRuns : membershipFolds?.view,
  };
  const mountedProjection = {
    ...projection,
    isMessageHidden: (event: MatrixEvent, id: string) =>
      messageData.threadSummaryTimeline.hiddenEventIds.has(id) ||
      messageData.secretRequestTimeline.hiddenEventIds.has(id) ||
      // Parked or embedded notices do not take part in the mounted author walk.
      !!p.hiddenCanvasIds?.has(id) ||
      isTimelineRowHidden(event, p),
  };
  const getRow = (event: MatrixEvent) => timelineRow(event, mountedProjection);
  const scheduledPlacement = threadId ? { turnFolds: turnView, getRow } : undefined;
  const getRoomAbsoluteIndex = (index: number): number | undefined => {
    for (let position = (p.windowStart ?? 0) + index; position >= 0; position -= 1) {
      const entry = p.roomRowEntries?.[position];
      if (!entry) break;
      const { fold } = timelineRow(entry.event, projection);
      // An audit skipped by folding can still have a loaded entry.
      if (fold ? fold.unread : !isSilentScheduledEvent(entry.event, timelineSet.room ?? undefined))
        return entry.absoluteIndex;
      // Only the seed above the room window looks past rows without an unread position.
      if (index >= 0) break;
    }
    return undefined;
  };
  const { byAnchor, anchorByTail } = messageData.attachmentSends ?? {};
  const rowContexts = foldMountedTimelineRowContexts({
    indexes: p.virtualItems
      .filter((item) => item.index >= leadingOffset)
      .map((item) => item.index - leadingOffset),
    getEvent: getRowEvent,
    getRow,
    continuesAfterMetadata: threadId ? p.continuesAfterMetadata : undefined,
    hasContentAfter: threadId ? undefined : p.hasContentAfterRoomRow,
    breaksAuthorGroup: threadId
      ? messageData.isScheduledPromptRow
      : historicalActivityBoundary(messageData.readHistoricalActivity),
    countAttachments: (event) =>
      countTimelineAttachments(
        event,
        p.getRowTimelineSet?.(event) ?? timelineSet,
        byAnchor?.get(event.getId() ?? ''),
        messageData.pasteAttachments
      ),
    attachmentReplyAnchors: anchorByTail,
    getDatedRowBeforeWindow: threadId
      ? undefined
      : () =>
          previousTimelineRow(
            (i) => p.roomRowEntries?.[i]?.event,
            p.windowStart ?? 0,
            getRow,
            rowOwnsDate
          )?.event,
    getAbsoluteIndex: threadId ? undefined : getRoomAbsoluteIndex,
    readUptoAbsoluteIndex: threadId ? undefined : p.readUptoAbsoluteIndex,
    threadUnreadId: p.threadUnreadId,
    groupStartIndex: p.forkDivider?.index,
    showFirstDate: p.showFirstDate,
    isQuietMarker: (event) => p.isQuietMarkerRow(event, messageData, timelineSet),
    joinsQuietRun: p.joinsQuietMarkerRun
      ? (event) => p.joinsQuietMarkerRun!(event, messageData, timelineSet)
      : undefined,
  });

  const renderTile = (item: VirtualItem): ReactNode => {
    if (leadingOffset && item.index === 0) {
      return (
        <VirtualTile key={item.key} ref={p.measureElement} virtualItem={item}>
          {leadingNode}
        </VirtualTile>
      );
    }
    const eventIndex = item.index - leadingOffset;
    const event = getRowEvent(eventIndex);
    const loadOlder = eventIndex === p.threadLoadOlderAt;
    if (
      !event ||
      (item.size === 0 && omitsEmptyTimelineTile(event, turnView?.hiddenIds, loadOlder))
    ) {
      return p.captureRowEvents?.run(item.key, () => null) ?? null;
    }
    const {
      id,
      turn: turnBreak,
      membership: fold,
      membershipDisclosure: membershipFold,
      silent: silentRunFold,
      quiet: roomQuietFold,
      hasMessage,
    } = timelineRow(event, projection);
    const disclosedFold = membershipFold ?? roomQuietFold;
    const context = rowContexts.get(eventIndex);
    let row: TimelineMessageRow | undefined;
    if (hasMessage && context && !context.inQuietRun) {
      const quietRun = context.quietRunIndexes?.flatMap((index): TimelineMessageRow[] => {
        const marker = getRowEvent(index);
        const eventId = marker?.getId();
        return marker && eventId
          ? [{ eventId, event: marker, index, timelineSet, collapse: false, highlighted: false }]
          : [];
      });
      row = {
        eventId: id,
        event,
        index: eventIndex,
        timelineSet,
        collapse: context.collapse,
        multiAttachmentGroup: context.multiAttachmentGroup,
        highlighted: p.focusItem?.eventId === id && p.focusItem.highlight,
        reply: projectTimelineReply(event, context.replyAboveId, messageData, scheduledPlacement),
        quietRun,
      };
    }
    const forkingHere =
      p.forkingDivider !== undefined &&
      (p.forkingDivider.index === eventIndex ||
        !!context?.quietRunIndexes?.includes(p.forkingDivider.index));
    return (
      <VirtualTile key={item.key} ref={p.measureElement} virtualItem={item}>
        <MemoizedTimelineRowContent
          tileKey={item.key}
          beginRowInteraction={p.beginRowInteraction}
          eventId={id}
          roomRowIndex={threadId ? undefined : eventIndex}
          row={row}
          messageData={messageData}
          renderEvent={p.renderEvent}
          rowDataRevision={p.rowDataRevision}
          captureRowEvents={p.captureRowEvents}
          liveExpansionCandidate={row && p.isLiveExpansionCandidate?.(id)}
          unreadMarkerRef={unreadMarkerRef}
          unreadDivider={context?.unreadDivider}
          localDay={localDayKey}
          dayDividerTs={context?.dayDivider ? event.getTs() : undefined}
          turnBreakFold={turnBreak?.fold}
          turnBreakOpen={turnBreak?.open}
          onToggleTurnFold={turnBreak ? turnFolds?.toggle : undefined}
          silentRunFold={silentRunFold}
          silentRunViewerId={
            silentRunFold || turnBreak?.fold.activity ? timelineSet.room?.myUserId : undefined
          }
          activityRows={
            turnBreak?.fold.activity && p.threadEvents
              ? { events: p.threadEvents, timelineSet }
              : undefined
          }
          roomFold={disclosedFold}
          membershipFoldOpen={disclosedFold && fold?.open}
          onToggleMembershipFold={disclosedFold && membershipFolds?.toggle}
          forkDividerNode={p.forkDivider?.index === eventIndex ? p.forkDivider.node : undefined}
          forkingDividerNode={forkingHere ? p.forkingDivider?.node : undefined}
          forkDraftPrefixClassName={p.forkDraftPrefixClassName}
        />
        {/* Canvas placement hides the message, not annotations already attached to its tile. */}
        {!threadId &&
          (row || fold?.open === false || p.hiddenCanvasIds?.has(id)) &&
          p.renderAfterRoomRow?.(id)}
        {loadOlder && p.threadLoadOlderNode && (
          <div style={{ userSelect: 'none', WebkitUserSelect: 'none' }}>
            {p.threadLoadOlderNode}
          </div>
        )}
      </VirtualTile>
    );
  };
  return p.virtualItems.map(renderTile);
};
