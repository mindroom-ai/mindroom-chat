import {
  memo,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type Ref,
  type SetStateAction,
} from 'react';
import { InlineCanvasPlacementContext } from '../messages/canvas/inlineCanvasPlacement';
import { captionShowsHiddenPaste } from '../messages/pasteAttachments';
import { countTimelineAttachments, visibleSendAttachments } from './timelineAttachmentCount';
import { historicalActivityText } from '../plugins/historicalActivity';
import {
  InlineSecretRequestsContext,
  SecretRequestRowScopeContext,
  type SecretRequestRowScope,
} from '../messages/inlineSecretRequests';
import { useTranslation } from 'react-i18next';
import dayjs from 'dayjs';
import { RelationType, type EventTimelineSet, type MatrixEvent } from 'matrix-js-sdk';
import type { VirtualItem } from '@tanstack/react-virtual';
import { trackDisplayedRoomPermalink } from '../event-store/cache/eventRepository';
import type { SyncEngine } from '../event-store/engine';
import { RoomDayDivider } from './RoomTimeline.css';
import * as dividerCss from './TimelineDisclosure.css';
import { getEventReactions, reactionOrEditEvent } from '../matrix/room';
import { today, timeDayMonthYear, yesterday } from '../lib/time';
import { localDigits } from '../lib/localDigits';
import { ChronologicalRoom } from '../messages/layout/chronologicalRoom';
import { settingsAtom } from '../preferences/settings';
import { useSettingValue } from '../preferences/useSettingValue';
import { VirtualTile } from '../ui/VirtualTile';
import { RowInteractionScope, type BeginRowInteraction } from '../ui/rowInteraction';
import { MessageRowBoundary } from '../messages/content/MessageRowBoundary';
import type { TimelineMessageData, TimelineMessageRow } from './message-rendering/types';
import type { RowEventCapture } from './message-rendering/useDecryptionRepaint';
import { hasThreadReplies } from './message-rendering/useTimelineMessageFeature';
import type { ThreadRecord } from '../event-store/threads/types';
import { memberTimelineSet } from '../event-store/timeline/attachmentSendPresentation';
import type { AttachmentSendRows } from './attachmentSendRows';
import {
  getRenderableEventEntries,
  type TimelineEventEntry,
} from '../event-store/timeline/roomTimelineEvents';
import {
  buildClassicRoomRowEntries,
  getClassicHistoryStart,
  placeClassicWindow,
  type ClassicWindow,
} from './roomTimelineClassicRows';
import { getShownHistoryReplies } from '../event-store/timeline/classicHistoryReplies';
import type { RoomTimelineFocusItem } from './roomFocusScrollController';
import type { RecalibrateFilterOpts, Timeline } from '../event-store/timeline/timelinePagination';
import {
  DAY_DIVIDER_ESTIMATE_PX,
  estimateRoomRowHeight,
  estimateThreadRowHeight,
  type MessageRowEstimateOptions,
} from './timelineRowEstimate';
import { replyNeedingNoQuote } from './pluginHiddenRows';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import {
  foldMountedTimelineRowContexts,
  genuineReplyEventId,
  rowOwnsDate,
  startsTimelineDay,
  type ThreadAuthorContinuation,
} from './timelineRowFold';
import type { ThreadTurnFold, ThreadTurnFoldView } from './threadTurnFolds';
import { TurnBreak } from './TurnBreak';
import {
  heldFoldHeight,
  type RenderedRoomRows,
  type MembershipFold,
  type MembershipFoldState,
  type MembershipFoldView,
  type SilentRunFold,
} from './membershipFolds';
import { SilentRunBreak } from './SilentRunAuditCard';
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
 * threads hold and those its history pages brought, from the start of the history it holds on
 * (`placeClassicWindow` places its window). A thread shows none of them.
 */
export const useRoomRowEntries = (
  o: Omit<RecalibrateFilterOpts, 'showThreadRepliesInRoom' | 'threadId'> & {
    eventId?: string;
    subscribeRoomRecovery?: SyncEngine['subscribeRoomRecovery'];
    timeline: Timeline;
    setTimeline: Dispatch<SetStateAction<Timeline>>;
    showThreadRepliesInRoom: boolean;
  }
) => {
  const {
    room,
    timeline,
    setTimeline,
    subscribeRoomRecovery,
    showThreadRepliesInRoom: classic,
  } = o;
  const { cachedPermalinkEventId, linkedTimelines } = timeline;
  const saved =
    cachedPermalinkEventId === o.eventId && cachedPermalinkEventId
      ? linkedTimelines[0]?.getEvents()[0]
      : undefined;
  useLayoutEffect(() => {
    if (!saved || !subscribeRoomRecovery) return;
    const untrack = trackDisplayedRoomPermalink(room, saved);
    const unsubscribe = subscribeRoomRecovery(room.roomId, (events) => {
      // Recovery revises the canonical row in place, without announcing a live arrival.
      if (!events?.includes(saved)) return;
      setTimeline((current) =>
        current.linkedTimelines === linkedTimelines ? { ...current } : current
      );
    });
    return () => {
      unsubscribe();
      untrack();
    };
  }, [linkedTimelines, room, saved, setTimeline, subscribeRoomRecovery]);
  const trustVersion = useAgentTrustVersion(room.roomId);
  const { roomEntryCount, renderableEventEntries } = useMemo(() => {
    void trustVersion; // A silent wake can enter or leave the visible rows when trust changes.
    const entries = getRenderableEventEntries(
      timeline.linkedTimelines,
      room,
      undefined,
      o.ignoredUsersSet,
      o.showHiddenEvents,
      o.hideMembershipEvents,
      o.hideNickAvatarEvents,
      classic
    );
    if (!classic) return { roomEntryCount: entries.length, renderableEventEntries: entries };
    const filters = {
      ignoredUsersSet: o.ignoredUsersSet,
      showHiddenEvents: o.showHiddenEvents,
      hideMembershipEvents: o.hideMembershipEvents,
      hideNickAvatarEvents: o.hideNickAvatarEvents,
    };
    const historyReplies = getShownHistoryReplies(room, timeline.linkedTimelines, filters);
    return {
      roomEntryCount: entries.length,
      renderableEventEntries: buildClassicRoomRowEntries(
        room,
        entries,
        historyReplies,
        filters,
        getClassicHistoryStart(timeline.linkedTimelines)
      ),
    };
  }, [
    classic,
    o.hideMembershipEvents,
    o.hideNickAvatarEvents,
    o.ignoredUsersSet,
    o.showHiddenEvents,
    room,
    timeline,
    trustVersion,
  ]);
  const classicWindowRef = useRef<ClassicWindow>(undefined);
  const previousWindow = classic ? classicWindowRef.current : undefined;
  const windowTimeline = useMemo(() => {
    const range = placeClassicWindow(
      previousWindow,
      timeline,
      renderableEventEntries,
      roomEntryCount
    );
    return range === timeline.range ? timeline : { ...timeline, range };
  }, [previousWindow, renderableEventEntries, roomEntryCount, timeline]);
  useLayoutEffect(() => {
    const { range } = windowTimeline;
    classicWindowRef.current = classic
      ? {
          source: timeline.range,
          chain: timeline.linkedTimelines,
          range,
          firstRowId: renderableEventEntries[range.start]?.event.getId(),
        }
      : undefined;
    // The state follows a window that kept its first row, so pages from it start where it is.
    if (classic && range !== timeline.range) {
      const shown = timeline.range;
      setTimeline((current) => (current.range === shown ? { ...current, range } : current));
    }
  }, [
    classic,
    renderableEventEntries,
    setTimeline,
    timeline.linkedTimelines,
    timeline.range,
    windowTimeline,
  ]);
  const renderableEvents = useMemo(
    () => renderableEventEntries.map(({ event }) => event),
    [renderableEventEntries]
  );
  return { renderableEventEntries, renderableEvents, windowTimeline };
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
/** A turn's break (`TurnBreak`): its pill and the padding around it. */
const TURN_BREAK_ESTIMATE_PX = 42;
const SILENT_BREAK_ESTIMATE_PX = 26 + ROOM_ROW_UNMEASURED_PX;
const estimateDayDivider = (
  event: MatrixEvent,
  above: MatrixEvent | undefined,
  chronologicalRoom = false
) =>
  startsTimelineDay(event, above, chronologicalRoom)
    ? DAY_DIVIDER_ESTIMATE_PX - (chronologicalRoom ? 8 : 0)
    : 0;
const isDatedFold = (state: MembershipFoldState | undefined) => !!state && 'runs' in state.fold;
const isUndatedBreak = (state: MembershipFoldState | undefined) =>
  state?.open === false && !isDatedFold(state);

const previousVisible = (
  get: (index: number) => MatrixEvent | undefined,
  index: number,
  hidden: (event: MatrixEvent) => boolean
) => {
  for (let i = index - 1; i >= 0; i -= 1) {
    const event = get(i);
    if (event && !hidden(event)) return event;
  }
  return undefined;
};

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
  manualExpansionState?: ReadonlyMap<string, boolean>;
  pasteAttachments?: TimelineMessageData['pasteAttachments'];
  attachmentSendsByAnchor?: AttachmentSendRows['byAnchor'];
  /** Rows that show nothing: priced as nothing, like the size they then get. */
  hiddenIds?: ReadonlySet<string>;
};

export type RoomRowSizingOptions = SharedRowSizingOptions & {
  readHistoricalActivity?: TimelineMessageData['readHistoricalActivity'];
  chronologicalRoom?: boolean;
  /** Extra rows to look past for dates, without changing their usual size estimates. */
  isHiddenForDate?: (event: MatrixEvent) => boolean;
  showThreadRepliesInRoom?: boolean;
  /** Whether index 0 of the room virtualizer holds the intro or leading pins. */
  hasRoomLeadingTile?: boolean;
  roomWindowRows?: readonly MatrixEvent[];
  windowStart?: number;
  roomRowsRef: MutableRefObject<MatrixEvent[]>;
  activeRangeRef?: MutableRefObject<Timeline['range']>;
  threadRecordMapRef?: MutableRefObject<ReadonlyMap<string, ThreadRecord>>;
  /** The room's folded membership runs, read through refs as the rows are. */
  membershipFoldsRef?: MutableRefObject<MembershipFoldView>;
  /** The room's list as it last rendered (`useMembershipFoldRowSizes`). */
  renderedRoomRowsRef?: MutableRefObject<RenderedRoomRows>;
  timelineSet?: EventTimelineSet;
};

export type ThreadRowSizingOptions = SharedRowSizingOptions & {
  threadEvents: readonly MatrixEvent[];
  /** -1 is a leading tile; other indices put the control after that event. */
  threadLoadOlderAt?: number;
  /** The open thread's folded turns: a break adds its height to its row, which it alone fills. */
  turnFolds?: ThreadTurnFoldView;
  silentRuns?: MembershipFoldView;
  getRowTimelineSet?: (event: MatrixEvent) => EventTimelineSet | undefined;
  continuesAfterMetadata?: ThreadAuthorContinuation;
};

export type TimelineRowSizing = {
  estimateSize: (index?: number) => number;
  getItemKey: (index: number) => string | number;
};

const INLINE_PASTE_ESTIMATE_PX = 155;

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
  const send = o.attachmentSendsByAnchor?.get(id);
  const caption = send?.caption;
  const captionId = caption?.getId() ?? id;
  const pastes = o.pasteAttachments?.byCaption.get(captionId);
  let attachmentCaption: MessageRowEstimateOptions['attachmentCaption'];
  let anchorSet = timelineSet;
  if (priceCaption && send && caption && caption !== send.anchor) {
    const setFor = (event: MatrixEvent) =>
      timelineSet?.room ? memberTimelineSet(timelineSet.room, event, timelineSet) : timelineSet;
    // Keep a single media allowance, but not for a file already drawn inline in the caption.
    const file = visibleSendAttachments(send, o.pasteAttachments)[0];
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

export const roomTimelineRowSizing = (o: RoomRowSizingOptions): TimelineRowSizing => {
  const leadingOffset = o.hasRoomLeadingTile ? 1 : 0;
  const estimateOpts = {
    ...sharedEstimateOptions(o),
    chronologicalRoom: o.chronologicalRoom,
  };
  const skipsDate = (row: MatrixEvent): boolean => {
    const id = row.getId() ?? '';
    const fold = o.membershipFoldsRef?.current.breaks.get(id);
    return (
      !rowOwnsDate(row, isUndatedBreak(fold)) ||
      (!!o.chronologicalRoom &&
        !isDatedFold(fold) &&
        !!(o.hiddenIds?.has(id) || o.isHiddenForDate?.(row)))
    );
  };
  const estimateSize = (index?: number): number => {
    if (leadingOffset && index === 0) return ROOM_LEADING_ESTIMATE_PX;
    const rows = o.roomRowsRef.current;
    const rowIndex = index === undefined ? undefined : index - leadingOffset;
    const position =
      rowIndex === undefined ? undefined : (o.activeRangeRef?.current.start ?? 0) + rowIndex;
    const event = position === undefined ? undefined : rows[position];
    if (!event || position === undefined) {
      return o.compactLayout
        ? ROOM_ROW_ESTIMATE_PX.compact
        : ROOM_ROW_ESTIMATE_PX.comfortable + ROOM_ROW_UNMEASURED_PX;
    }
    const id = event.getId() ?? '';
    const membershipFold = o.membershipFoldsRef?.current.breaks.get(id);
    const dayPx = () =>
      estimateDayDivider(
        event,
        previousVisible((i) => rows[i], position, skipsDate),
        o.chronologicalRoom
      );
    if (membershipFold?.open === false) {
      const heldPx = o.renderedRoomRowsRef
        ? heldFoldHeight(o.renderedRoomRowsRef.current.sizes, membershipFold.fold)
        : 0;
      if (heldPx > 0) return heldPx;
      if (!isDatedFold(membershipFold)) return TURN_BREAK_ESTIMATE_PX + ROOM_ROW_UNMEASURED_PX;
      return SILENT_BREAK_ESTIMATE_PX + dayPx();
    }
    if (o.hiddenIds?.has(id)) return 0;
    const breakPx = membershipFold ? TURN_BREAK_ESTIMATE_PX : 0;
    const { pastePx, contentOpts } = rowContentSizing(o, id, o.timelineSet, !o.compactLayout);
    const extraPx = breakPx + pastePx + (o.chronologicalRoom && !skipsDate(event) ? dayPx() : 0);
    const historicalActivityBody = historicalActivityText(o.readHistoricalActivity?.(event));
    if (o.compactLayout && !historicalActivityBody) return ROOM_ROW_ESTIMATE_PX.compact + extraPx;
    const above = rows[position - 1];
    const threadBadge =
      !o.showThreadRepliesInRoom && hasThreadReplies(o.threadRecordMapRef?.current.get(id));
    return (
      estimateRoomRowHeight(event, above, {
        historicalActivityBody,
        forceAuthorHeader: !!(above && o.readHistoricalActivity?.(above)),
        ...estimateOpts,
        ...contentOpts,
        threadBadge,
      }) +
      ROOM_ROW_UNMEASURED_PX +
      extraPx
    );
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
  const estimateSize = (index?: number): number => {
    if (leadingOffset && index === 0) return THREAD_LOAD_OLDER_ESTIMATE_PX;
    const eventIndex = index === undefined ? undefined : index - leadingOffset;
    const event = eventIndex === undefined ? undefined : o.threadEvents[eventIndex];
    if (eventIndex === undefined || !event) {
      return o.compactLayout
        ? THREAD_ONE_LINE_ESTIMATE_PX.compact
        : THREAD_ONE_LINE_ESTIMATE_PX.comfortable;
    }
    const id = event.getId() ?? '';
    const boundaryPx = eventIndex === o.threadLoadOlderAt ? THREAD_LOAD_OLDER_ESTIMATE_PX : 0;
    const silentFold = o.silentRuns?.breaks.has(id);
    if (o.hiddenIds?.has(id)) return boundaryPx;
    const open = o.turnFolds?.breaks.get(id)?.open;
    if (open === false) return TURN_BREAK_ESTIMATE_PX;
    if (!silentFold && isRowlessTimelineEvent(event)) return boundaryPx;
    const above = previousVisible(
      (i) => o.threadEvents[i],
      eventIndex,
      (candidate) => {
        const candidateId = candidate.getId() ?? '';
        return (
          !!o.hiddenIds?.has(candidateId) ||
          o.turnFolds?.breaks.get(candidateId)?.open === false ||
          (!!silentFold && isRowlessTimelineEvent(candidate))
        );
      }
    );
    if (silentFold) return SILENT_BREAK_ESTIMATE_PX + estimateDayDivider(event, above);
    const { pastePx, contentOpts } = rowContentSizing(o, id, o.getRowTimelineSet?.(event));
    const row = estimateThreadRowHeight(event, above, {
      ...estimateOpts,
      ...contentOpts,
      authorGroupContinues: o.continuesAfterMetadata?.(eventIndex, event),
    });
    return row + pastePx + (open ? TURN_BREAK_ESTIMATE_PX : 0) + boundaryPx;
  };
  const getItemKey = (index: number): string | number => {
    if (leadingOffset && index === 0) return THREAD_LOAD_OLDER_KEY;
    const eventIndex = index - leadingOffset;
    return o.threadEvents[eventIndex]?.getId() ?? eventIndex;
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

/**
 * Whether the approval, voice echo, reply card or model change plan or a plugin hides the row,
 * its sender is ignored, or it is redacted and hidden events are not shown. Callers handle
 * hiding by the title, secret request and turn fold plans.
 */
export const isTimelineRowHidden = (
  event: MatrixEvent,
  {
    messageData: {
      approvalTimeline,
      voiceTranscripts,
      replyCards,
      modelChanges,
      pasteAttachments,
      attachmentSends,
      workflowRunShelves,
      pluginGroups,
    },
    ignoredUsersSet,
    showHiddenEvents,
    isHiddenByPlugin = NEVER_HIDDEN,
  }: {
    messageData: Pick<TimelineMessageData, 'approvalTimeline' | 'voiceTranscripts'> &
      Partial<
        Pick<
          TimelineMessageData,
          | 'modelChanges'
          | 'replyCards'
          | 'pasteAttachments'
          | 'attachmentSends'
          | 'workflowRunShelves'
          | 'pluginGroups'
        >
      >;
    ignoredUsersSet: ReadonlySet<string>;
    showHiddenEvents: boolean;
    isHiddenByPlugin?: (event: MatrixEvent) => boolean;
  }
): boolean => {
  const id = event.getId() ?? '';
  if (
    approvalTimeline.hiddenEventIds.has(id) ||
    voiceTranscripts.hiddenEventIds.has(id) ||
    (!!pasteAttachments?.hiddenEventIds.has(id) && !attachmentSends?.byAnchor.has(id)) ||
    !!attachmentSends?.hiddenEventIds.has(id) ||
    !!modelChanges?.hiddenEventIds.has(id) ||
    !!replyCards?.hiddenEventIds.has(id) ||
    !!workflowRunShelves?.hiddenEventIds.has(id) ||
    !!pluginGroups?.hiddenEventIds.has(id)
  ) {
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
  renderEvent: (row: TimelineMessageRow, data: TimelineMessageData) => ReactNode | null;
  rowDataRevision?: unknown;
  captureRowEvents?: RowEventCapture;
  liveExpansionCandidate?: boolean;
  turnBreakFold: ThreadTurnFold | undefined;
  turnBreakOpen: boolean | undefined;
  onToggleTurnFold: ((fold: ThreadTurnFold) => void) | undefined;
  silentRunFold: SilentRunFold | undefined;
  silentRunViewerId?: string;
  membershipFold: MembershipFold | undefined;
  membershipFoldOpen: boolean | undefined;
  onToggleMembershipFold: ((fold: MembershipFold) => void) | undefined;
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
    a.previousEventId === b.previousEventId &&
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
  const { row, turnBreakFold, membershipFold, captureRowEvents, tileKey } = p;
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
  const renderMessage = (message: TimelineMessageRow) => {
    const rendered = p.renderEvent(message, p.messageData);
    // A row waiting for its first decryption still owns its day in a chronological room.
    if (rendered === null) return chronologicalRoom ? dayDivider : null;
    return (
      <>
        {p.forkDividerNode}
        {p.unreadDivider && <UnreadDivider separatorRef={p.unreadMarkerRef} />}
        {dayDivider}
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
  const content = p.silentRunFold ? (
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
    <div data-room-row-index={p.roomRowIndex}>
      {p.membershipFoldOpen === false && p.unreadDivider && (
        <UnreadDivider separatorRef={p.unreadMarkerRef} />
      )}
      {turnBreakFold ? (
        <TurnBreak
          count={turnBreakFold.count}
          open={p.turnBreakOpen!}
          onToggle={() => p.onToggleTurnFold?.(turnBreakFold)}
        />
      ) : membershipFold ? (
        <MembershipBreak
          summary={membershipFold.summary}
          open={p.membershipFoldOpen!}
          onToggle={() => p.onToggleMembershipFold?.(membershipFold)}
        />
      ) : undefined}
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
 * draft's divider goes under the row it names. A thread's folded turn hides its middle rows, and
 * the first of them draws the turn's break, open or not, above its own dividers. A closed fold of
 * the room's membership events is one row (`RoomRowProjection`), which draws its break under the
 * unread divider; an open one draws its break above its first row.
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
  /** The same, of a loaded event by its ID: no row quotes such a message. */
  isHiddenByPluginId?: (eventId: string) => boolean;
  renderEvent: (row: TimelineMessageRow, data: TimelineMessageData) => ReactNode | null;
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
  membershipFolds?: { view: MembershipFoldView; toggle: (fold: MembershipFold) => void };
  silentRuns?: MembershipFoldView;
  /** Receives the "New messages" line, so the timeline knows when it is in view. */
  unreadMarkerRef?: Ref<HTMLDivElement>;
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
  const foldAt = (event: MatrixEvent | undefined) =>
    (threadId ? p.silentRuns : membershipFolds?.view)?.breaks.get(event?.getId() ?? '');
  const getRoomAbsoluteIndex = (index: number): number | undefined => {
    let position = (p.windowStart ?? 0) + index;
    while (position >= 0) {
      const entry = p.roomRowEntries?.[position];
      if (!entry || !isSilentScheduledEvent(entry.event, timelineSet.room ?? undefined))
        return entry?.absoluteIndex;
      // The negative index seeds the fold walk from above the window. Unlike an in-window
      // audit, a fold above it must be looked past to find the previous unread position.
      if (index >= 0) return undefined;
      position -= 1;
    }
    return undefined;
  };
  const isRowHidden = (event: MatrixEvent): boolean => {
    const audit = foldAt(event)?.fold;
    if (audit && 'runs' in audit) return false;
    const id = event.getId() ?? '';
    return (
      !!turnFolds?.view.hiddenIds.has(id) ||
      turnFolds?.view.breaks.get(id)?.open === false ||
      messageData.threadSummaryTimeline.hiddenEventIds.has(id) ||
      messageData.secretRequestTimeline.hiddenEventIds.has(id) ||
      // Parked or embedded notices do not take part in the mounted author walk.
      !!p.hiddenCanvasIds?.has(id) ||
      isTimelineRowHidden(event, {
        messageData,
        ignoredUsersSet: p.ignoredUsersSet,
        showHiddenEvents: p.showHiddenEvents,
        isHiddenByPlugin: p.isHiddenByPlugin ?? NEVER_HIDDEN,
      })
    );
  };
  const { byAnchor, anchorByTail } = messageData.attachmentSends ?? {};
  const rowContexts = foldMountedTimelineRowContexts({
    indexes: p.virtualItems
      .filter((item) => item.index >= leadingOffset)
      .map((item) => item.index - leadingOffset),
    getEvent: getRowEvent,
    isSkipped: isRowHidden,
    continuesAfterMetadata: threadId ? p.continuesAfterMetadata : undefined,
    hasContentAfter: threadId ? undefined : p.hasContentAfterRoomRow,
    breaksAuthorGroup:
      !threadId && messageData.readHistoricalActivity
        ? (event) => messageData.readHistoricalActivity?.(event) !== undefined
        : undefined,
    countAttachments: (event) =>
      countTimelineAttachments(
        event,
        p.getRowTimelineSet?.(event) ?? timelineSet,
        byAnchor?.get(event.getId() ?? ''),
        messageData.pasteAttachments
      ),
    resolveReplyTarget: anchorByTail?.size
      ? (eventId) => anchorByTail.get(eventId) ?? eventId
      : undefined,
    isFoldBreak: (index) => foldAt(getRowEvent(index))?.open === false,
    isDatedFold: (index) => isDatedFold(foldAt(getRowEvent(index))),
    getDatedRowBeforeWindow: threadId
      ? undefined
      : () =>
          previousVisible(
            (i) => p.roomRowEntries?.[i]?.event,
            p.windowStart ?? 0,
            (event) => isRowHidden(event) || !rowOwnsDate(event, isUndatedBreak(foldAt(event)))
          ),
    getAbsoluteIndex: threadId ? undefined : getRoomAbsoluteIndex,
    readUptoAbsoluteIndex: threadId ? undefined : p.readUptoAbsoluteIndex,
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
    const id = event?.getId() ?? '';
    if (
      !event ||
      (item.size === 0 && (reactionOrEditEvent(event) || turnFolds?.view.hiddenIds.has(id)))
    ) {
      return p.captureRowEvents?.run(item.key, () => null) ?? null;
    }
    const context = rowContexts.get(eventIndex);
    const turnBreak = turnFolds?.view.breaks.get(id);
    const fold = foldAt(event);
    const silentRunFold = fold && 'runs' in fold.fold ? fold.fold : undefined;
    const membershipFold = fold && 'summary' in fold.fold ? fold.fold : undefined;
    let row: TimelineMessageRow | undefined;
    if (fold?.open !== false && context && !context.inQuietRun && !isRowlessTimelineEvent(event)) {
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
        previousEventId: replyNeedingNoQuote(
          event,
          context.inPlaceReplyEventId,
          (replyId) =>
            (p.isHiddenByPluginId ?? NEVER_HIDDEN)(replyId) ||
            messageData.voiceTranscripts.hiddenEventIds.has(replyId) ||
            captionShowsHiddenPaste(messageData.pasteAttachments, id, replyId)
        ),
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
          silentRunViewerId={silentRunFold ? timelineSet.room?.myUserId : undefined}
          membershipFold={membershipFold}
          membershipFoldOpen={membershipFold ? fold?.open : undefined}
          onToggleMembershipFold={membershipFold ? membershipFolds?.toggle : undefined}
          forkDividerNode={p.forkDivider?.index === eventIndex ? p.forkDivider.node : undefined}
          forkingDividerNode={forkingHere ? p.forkingDivider?.node : undefined}
          forkDraftPrefixClassName={p.forkDraftPrefixClassName}
        />
        {/* Canvas placement hides the message, not annotations already attached to its tile. */}
        {!threadId &&
          (row || fold?.open === false || p.hiddenCanvasIds?.has(id)) &&
          p.renderAfterRoomRow?.(id)}
        {eventIndex === p.threadLoadOlderAt && p.threadLoadOlderNode && (
          <div style={{ userSelect: 'none', WebkitUserSelect: 'none' }}>
            {p.threadLoadOlderNode}
          </div>
        )}
      </VirtualTile>
    );
  };
  return p.virtualItems.map(renderTile);
};
