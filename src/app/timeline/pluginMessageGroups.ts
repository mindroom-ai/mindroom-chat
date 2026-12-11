import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import { useLayoutEffect, useMemo, useRef } from 'react';
import {
  EventStatus,
  type EventTimeline,
  type EventTimelineSet,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import type { ClientConfig } from '../config/useClientConfig';
import { getFinishingEdit } from '../event-store/threads/streamFinish';
import { getKnownThreadReplyCount } from '../event-store/threads/threadRecord';
import { compareThreadRenderOrder } from '../event-store/threads/threadRenderUtils';
import { isThreadReplyEvent } from '../event-store/threads/threadUtils';
import { getHistoryReplies } from '../event-store/timeline/classicHistoryReplies';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import { shouldRenderUnreadDividerAt } from '../event-store/timeline/timelineScrollUtils';
import {
  getTimelineMessageKind,
  isRowlessTimelineEvent,
} from '../event-store/timeline/timelineRowTypes';
import { isAwaitingDecryption } from '../matrix/decryptionWaits';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { readReplyPhase } from '../matrix/protocol/aiRun';
import {
  isSilentScheduledEvent,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
} from '../matrix/protocol/silentScheduleRun';
import { SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import {
  getEditedEvent,
  getEventReactions,
  getLatestMessageContent,
  hasUndecryptedNewerEdit,
  reactionOrEditEvent,
} from '../matrix/room';
import { shouldShowSteeredSeam } from '../messages/agent-run/steeredSeamVisibility';
import type { InlineSecretRequestPlan } from '../messages/inlineSecretRequests';
import { withWarmupActivity } from '../messages/live/useLiveReplyContent';
import {
  hasGroupRenderers,
  pickRenderer,
  readRendererGroupKey,
  type MatchedRenderer,
  type MessageRendererGroup,
  type PluginEvent,
} from '../plugins/messageRenderers';
import { usePluginClientConfig } from '../plugins/pluginConfig';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import { forkPrefixThreadId } from './forkPrefixTimelineSet';
import type { TimelineMessageData } from './message-rendering/types';
import { continuesGroup, genuineReplyEventId } from './timelineRowFold';

/** A row is still on its way to the server while its event, or its edit, is in one of these. */
export const PENDING_SEND_STATUSES: ReadonlySet<EventStatus | null> = new Set([
  EventStatus.ENCRYPTING,
  EventStatus.QUEUED,
  EventStatus.SENDING,
]);

/** The edit carries the send state of an edited row while it is still being sent or failed. */
export const getSendStateEvent = (event: MatrixEvent, editedEvent: MatrixEvent | undefined) =>
  editedEvent?.status ? editedEvent : event;

type Member = {
  event: MatrixEvent;
  pluginEvent: PluginEvent & { eventId: string };
  timelineSet: EventTimelineSet;
};
export type PluginMessageGroup = {
  members: readonly [Member, Member, ...Member[]];
  Component: MessageRendererGroup['Component'];
  tag: string;
  contentKey: string;
};
export type PluginMessageGroupPlan = {
  byAnchor: ReadonlyMap<string, PluginMessageGroup>;
  anchorByTail: ReadonlyMap<string, string>;
  hiddenEventIds: ReadonlySet<string>;
};
const NO_PLUGIN_GROUPS: PluginMessageGroupPlan = {
  byAnchor: new Map(),
  anchorByTail: new Map(),
  hiddenEventIds: new Set(),
};

type GroupRows = {
  events: readonly MatrixEvent[];
  roomId: string;
  threadId?: string;
  viewerId?: string;
  // Uses rowEditTimelineSet and rowEventRoom for fork prefix rows in threads.
  timelineSetFor: (event: MatrixEvent) => EventTimelineSet;
  isHidden: (event: MatrixEvent) => boolean;
  isFoldBreak?: (eventId: string) => boolean;
  isQuietMarker?: (event: MatrixEvent) => boolean;
  breakBeforeEventIds?: ReadonlySet<string>;
  pinnedIds?: ReadonlySet<string>;
  forksByPoint?: { has: (id: string) => boolean };
  forkPrefixEventIds?: ReadonlySet<string>;
  findResultId?: string;
  editingEventId?: string;
  hasThreadReplies?: (eventId: string) => boolean;
  getAbsoluteIndex?: (index: number) => number | undefined;
  readUptoAbsoluteIndex?: number;
  secretRequestPlan?: Pick<InlineSecretRequestPlan, 'byReply'>;
} & Pick<
  TimelineMessageData,
  'voiceTranscripts' | 'pasteAttachments' | 'replyCards' | 'approvalTimeline' | 'workflowRunShelves'
>;

const hasOverlay = (rows: GroupRows, id: string): boolean =>
  rows.voiceTranscripts.byVoiceId.has(id) ||
  rows.voiceTranscripts.pendingVoiceIds.has(id) ||
  !!rows.pasteAttachments?.byCaption.has(id) ||
  !!rows.replyCards?.byReply.has(id) ||
  rows.approvalTimeline.historyByResponseId.has(id) ||
  rows.approvalTimeline.fallbackGroupsByEventId.has(id) ||
  !!rows.secretRequestPlan?.byReply.has(id) ||
  !!rows.workflowRunShelves?.byAnchor.has(id);

// Match startsTurn's wake-up check without treating ordinary person messages as barriers.
const isAutomationTurnStart = (event: MatrixEvent): boolean => {
  if (reactionOrEditEvent(event)) return false;
  const content = event.getOriginalContent();
  const kind = content[SOURCE_KIND_KEY];
  return (
    typeof kind === 'string' &&
    (/^(scheduled|silent_scheduled|external_trigger|reactive_trigger|hook_dispatch)$/.test(kind) ||
      (kind === 'hook' && 'com.mindroom.original_sender' in content))
  );
};

export const isSilentScheduledWake = (event: MatrixEvent, room: Room | undefined): boolean =>
  !reactionOrEditEvent(event) &&
  event.getType() !== SILENT_SCHEDULE_RUN_EVENT_TYPE &&
  isSilentScheduledEvent(event, room);

// Match the time and event ID order of replies in buildClassicRoomRowEntries.
const sentBefore = (a: MatrixEvent, b: MatrixEvent): boolean => {
  const byTime = a.getTs() - b.getTs();
  return byTime === 0 ? (a.getId() ?? '') < (b.getId() ?? '') : byTime < 0;
};

/** Carry a filtered wake's boundary forward to the next loaded room row. */
export const collectRoomSilentWakeBreaks = (
  linkedTimelines: readonly EventTimeline[],
  room: Room,
  visibleEvents: readonly MatrixEvent[],
  showThreadRepliesInRoom: boolean
): ReadonlySet<string> | undefined => {
  if (!visibleEvents.length || !linkedTimelines.length) return undefined;
  type Item = { event: MatrixEvent; visible: boolean };
  const visibleIds = new Set(visibleEvents.map((event) => event.getId()));
  const roomItems: Item[] = [];
  const roomIds = new Set<string>();
  let hasWake = false;
  for (const timeline of linkedTimelines) {
    for (const event of timeline.getEvents()) {
      const id = event.getId();
      if (!id || roomIds.has(id)) continue;
      const visible = visibleIds.has(id);
      const wake =
        !visible &&
        isSilentScheduledWake(event, room) &&
        (showThreadRepliesInRoom || !isThreadReplyEvent(id, event.threadRootId));
      if (!visible && !wake) continue;
      roomItems.push({ event, visible });
      roomIds.add(id);
      hasWake ||= wake;
    }
  }

  const externalItems: Item[] = [];
  if (showThreadRepliesInRoom) {
    const externalIds = new Set<string>();
    const historyStart = linkedTimelines.find((part) => part.getEvents().length)?.getEvents()[0];
    const inHistory = (event: MatrixEvent) => !historyStart || !sentBefore(event, historyStart);
    const addExternal = (event: MatrixEvent, visible: boolean, threadId?: string) => {
      const id = event.getId();
      if (!id || id === threadId || roomIds.has(id) || externalIds.has(id)) return;
      if (!visible && (!inHistory(event) || !isSilentScheduledWake(event, room))) return;
      externalIds.add(id);
      externalItems.push({ event, visible });
      hasWake ||= !visible;
    };
    for (const event of visibleEvents) addExternal(event, true);
    for (const { id, liveTimeline } of room.getThreads?.() ?? []) {
      if (!liveTimeline) continue;
      for (const timeline of getLinkedTimelines(liveTimeline)) {
        for (const event of timeline.getEvents()) addExternal(event, false, id);
      }
    }
    for (const event of getHistoryReplies([...linkedTimelines])) addExternal(event, false);
  }
  if (!hasWake) return undefined;
  if (externalItems.length > 1)
    externalItems.sort((a, b) => (sentBefore(a.event, b.event) ? -1 : 1));

  const breaks = new Set<string>();
  let seenVisible = false;
  let sawWake = false;
  const visit = ({ event, visible }: Item) => {
    if (visible) {
      const id = event.getId();
      if (sawWake && id) breaks.add(id);
      sawWake = false;
      seenVisible = true;
    } else if (seenVisible) sawWake = true;
  };
  // Match Classic room row order without sorting the room timeline itself.
  let next = 0;
  for (const item of roomItems) {
    while (next < externalItems.length && sentBefore(externalItems[next]!.event, item.event)) {
      visit(externalItems[next++]!);
    }
    visit(item);
  }
  while (next < externalItems.length) visit(externalItems[next++]!);
  return breaks.size ? breaks : undefined;
};

export const collectThreadSilentWakeBreaks = (
  ownEvents: readonly MatrixEvent[],
  prefixEvents: readonly MatrixEvent[],
  visibleEvents: readonly MatrixEvent[],
  silentWakes: Iterable<MatrixEvent>,
  room: Room,
  roomForPrefix: (event: MatrixEvent) => Room | undefined
): ReadonlySet<string> | undefined => {
  const breaks = new Set<string>();
  // Prefix segments stay in their resolved order, even if their clocks disagree.
  const visibleIds = prefixEvents.length
    ? new Set(visibleEvents.map((event) => event.getId()))
    : undefined;
  let seenPrefix = false;
  let sawWake = false;
  for (const event of prefixEvents) {
    const owner = roomForPrefix(event);
    const id = event.getId();
    if (!isSilentScheduledEvent(event, owner)) {
      if (!id || !visibleIds?.has(id)) continue;
      if (sawWake) breaks.add(id);
      sawWake = false;
      seenPrefix = true;
    } else if (seenPrefix && isSilentScheduledWake(event, owner)) {
      sawWake = true;
    }
  }

  if (ownEvents.length > 1) {
    const wakesById = new Map<string, MatrixEvent>();
    for (const event of silentWakes) {
      const id = event.getId();
      if (id && event.status !== EventStatus.CANCELLED && isSilentScheduledWake(event, room))
        wakesById.set(id, event);
    }
    const sortedWakes = [...wakesById.values()].sort(compareThreadRenderOrder);
    let w = 0;
    // Own rows already use this order. Consume each wake just once, including ties by event ID.
    for (let i = 0; i < ownEvents.length && w < sortedWakes.length; i += 1) {
      const event = ownEvents[i]!;
      const before = w;
      while (w < sortedWakes.length && compareThreadRenderOrder(sortedWakes[w]!, event) <= 0)
        w += 1;
      if (i > 0 && w > before) {
        const id = event.getId();
        if (id) breaks.add(id);
      }
    }
  }
  return breaks.size ? breaks : undefined;
};

/** A single chronological pass over the loaded rows, without changing their positions. */
export const planPluginMessageGroups = (
  rows: GroupRows,
  config: ClientConfig | undefined,
  enabled = true
): PluginMessageGroupPlan => {
  // With no enabled group renderer, never read a row.
  if (!enabled || !hasGroupRenderers(config)) return NO_PLUGIN_GROUPS;
  const byAnchor = new Map<string, PluginMessageGroup>();
  const anchorByTail = new Map<string, string>();
  let active:
    { members: Member[]; matched: MatchedRenderer; key: string; prefix?: string } | undefined;
  const flush = () => {
    if (!active) return;
    const { members, matched } = active;
    const [head, second, ...tail] = members;
    if (head && second && matched.renderer.group) {
      const anchorId = head.pluginEvent.eventId;
      byAnchor.set(anchorId, {
        members: [head, second, ...tail],
        Component: matched.renderer.group.Component,
        tag: matched.tag,
        contentKey: JSON.stringify(
          members.map(({ pluginEvent: { eventId, content } }) => [eventId, content])
        ),
      });
      for (const {
        pluginEvent: { eventId },
      } of members.slice(1))
        anchorByTail.set(eventId, anchorId);
    }
    active = undefined;
  };
  let prevRenderedEventAbsoluteIndex: number | undefined;
  rows.events.forEach((event, index) => {
    const eventId = event.getId();
    if (!eventId) return;
    if (rows.breakBeforeEventIds?.has(eventId)) flush();
    const foldBreak = rows.isFoldBreak?.(eventId);
    const automationTurnStart = isAutomationTurnStart(event);
    if (
      !foldBreak &&
      (isRowlessTimelineEvent(event) ||
        rows.workflowRunShelves?.hiddenEventIds.has(eventId) ||
        rows.isHidden(event))
    ) {
      if (automationTurnStart) flush();
      return;
    }
    const eventAbsoluteIndex = rows.getAbsoluteIndex?.(index);
    if (
      shouldRenderUnreadDividerAt({
        readUptoAbsoluteIndex: rows.readUptoAbsoluteIndex,
        eventAbsoluteIndex,
        prevRenderedEventAbsoluteIndex,
      })
    )
      flush();
    prevRenderedEventAbsoluteIndex = eventAbsoluteIndex ?? prevRenderedEventAbsoluteIndex;

    const sender = event.getSender();
    const type = event.getType();
    if (
      foldBreak ||
      automationTurnStart ||
      !sender ||
      event.getStateKey() !== undefined ||
      getTimelineMessageKind(type) !== 'message' ||
      event.isRedacted() ||
      isAwaitingDecryption(event) ||
      eventId === rows.threadId ||
      eventId === event.threadRootId ||
      event.isThreadRoot ||
      (getKnownThreadReplyCount(event) ?? 0) > 0 ||
      rows.hasThreadReplies?.(eventId) ||
      genuineReplyEventId(event) ||
      rows.pinnedIds?.has(eventId) ||
      rows.forksByPoint?.has(eventId) ||
      eventId === rows.findResultId ||
      eventId === rows.editingEventId ||
      hasOverlay(rows, eventId)
    )
      return flush();

    const timelineSet = rows.timelineSetFor(event);
    if (!timelineSet.relations || getEventReactions(timelineSet, eventId)?.getRelations().length)
      return flush();
    const edit = getEditedEvent(eventId, event, timelineSet);
    const { status } = getSendStateEvent(event, edit);
    if (
      PENDING_SEND_STATUSES.has(status) ||
      status === EventStatus.NOT_SENT ||
      hasUndecryptedNewerEdit(eventId, event, timelineSet, edit)
    )
      return flush();
    const content = getLatestMessageContent(event, edit);
    // Fork-prefix messages are classified in their own room, not the destination room.
    const roomId = event.getRoomId() ?? rows.roomId;
    const isAgentSender = isTrustedMindroomAgent(sender, rows.viewerId, roomId);
    if (
      content.msgtype === 'm.bad.encrypted' ||
      readReplyPhase(content) === 'live' ||
      (isAgentSender && shouldShowSteeredSeam(content)) ||
      rows.isQuietMarker?.(event)
    )
      return flush();

    // The open thread's completion notice and finish receipt track the reply's own row.
    if (
      rows.threadId &&
      event.threadRootId === rows.threadId &&
      getFinishingEdit(event, { timelineSet })
    )
      return flush();

    const pluginEvent = {
      eventId,
      sender,
      type,
      roomId,
      content: isAgentSender ? withWarmupActivity(content) : content,
    };
    const matched = pickRenderer(config, pluginEvent, rows.viewerId);
    const key = matched && readRendererGroupKey(matched, pluginEvent);
    if (!matched || key === undefined) return flush();
    const prefix = forkPrefixThreadId(event, eventId, rows.forkPrefixEventIds);
    const previous = active?.members.at(-1);
    if (
      active &&
      previous &&
      (active.matched.renderer !== matched.renderer ||
        active.key !== key ||
        active.prefix !== prefix ||
        previous.pluginEvent.roomId !== pluginEvent.roomId ||
        previous.event.threadRootId !== event.threadRootId ||
        !continuesGroup(previous.event, event))
    )
      flush();
    active ??= { members: [], matched, key, prefix };
    active.members.push({ event, pluginEvent, timelineSet });
  });
  flush();
  return byAnchor.size
    ? { byAnchor, anchorByTail, hiddenEventIds: new Set(anchorByTail.keys()) }
    : NO_PLUGIN_GROUPS;
};

export const usePluginGroupPlan = (
  rows: GroupRows,
  enabled: boolean,
  collectBreakBeforeEventIds: () => ReadonlySet<string> | undefined
) => {
  const config = usePluginClientConfig();
  const grouping = enabled && hasGroupRenderers(config);
  // Don't scan unprojected timelines when there is no grouping to split.
  const breakBeforeEventIds = useMemo(
    () => (grouping ? collectBreakBeforeEventIds() : undefined),
    [collectBreakBeforeEventIds, grouping]
  );
  return useMemo(() => {
    if (!grouping) return undefined;
    const plan = planPluginMessageGroups({ ...rows, breakBeforeEventIds }, config);
    return plan.byAnchor.size ? plan : undefined;
  }, [breakBeforeEventIds, config, grouping, rows]);
};

/** Reset stale offscreen anchor sizes when their group changes. Mounted rows measure themselves. */
export const usePluginGroupAnchorMeasurements = (
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  events: readonly MatrixEvent[],
  plan: PluginMessageGroupPlan | undefined,
  hiddenIds: ReadonlySet<string>,
  estimate: (index: number) => number,
  indexOffset = 0
): void => {
  const estimateRef = useRef(estimate);
  estimateRef.current = estimate;
  const previous = useRef<PluginMessageGroupPlan['byAnchor']>(NO_PLUGIN_GROUPS.byAnchor);
  useLayoutEffect(() => {
    const before = previous.current;
    const current = plan?.byAnchor ?? NO_PLUGIN_GROUPS.byAnchor;
    previous.current = current;
    if (before.size === 0 && current.size === 0) return;
    events.forEach((event, index) => {
      const id = event.getId();
      if (!id || hiddenIds.has(id)) return;
      const previousGroup = before.get(id);
      const currentGroup = current.get(id);
      if (
        (previousGroup?.contentKey !== currentGroup?.contentKey ||
          previousGroup?.Component !== currentGroup?.Component) &&
        !virtualizer.elementsCache.get(id)?.isConnected
      ) {
        const itemIndex = index + indexOffset;
        virtualizer.resizeItem(itemIndex, estimateRef.current(itemIndex));
      }
    });
  }, [virtualizer, events, plan, hiddenIds, indexOffset]);
};

/** Turn detection uses normalized plugin content, including that of absorbed tails. */
export const createGroupedTurnContentLookup = (
  getRowContent: (event: MatrixEvent) => Record<string, unknown>,
  plan: PluginMessageGroupPlan | undefined
): typeof getRowContent => {
  if (!plan?.byAnchor.size) return getRowContent;
  const groupedContent = new Map<MatrixEvent, Record<string, unknown>>();
  for (const { members } of plan.byAnchor.values()) {
    for (const { event, pluginEvent } of members) groupedContent.set(event, pluginEvent.content);
  }
  return (event) => groupedContent.get(event) ?? getRowContent(event);
};

/** Give the finish receipt guard readable bounds without changing what the virtualizer measures. */
export const createGroupedReplyAboveVirtualizer = <
  T extends { elementsCache: ReadonlyMap<VirtualItem['key'], Element> },
>(
  virtualizer: T,
  plan: PluginMessageGroupPlan | undefined,
  scrollElement: HTMLElement | null
): T => {
  if (!plan?.byAnchor.size) return virtualizer;
  // useThreadReplyAbove reads elementsCache, measurementsCache and _holdOffset.
  return new Proxy(virtualizer, {
    get(target, property): unknown {
      if (property !== 'elementsCache') return Reflect.get(target, property);
      const tiles = new Map(target.elementsCache);
      const bounds = scrollElement && readableScrollBounds(scrollElement);
      for (const [id, tile] of target.elementsCache) {
        if (typeof id !== 'string') continue;
        const group = plan.byAnchor.get(id);
        if (!group) continue;
        const targets = new Map<string, HTMLElement>();
        for (const element of tile.querySelectorAll<HTMLElement>('[data-message-id]')) {
          const targetId = element.getAttribute('data-message-id');
          if (targetId && !targets.has(targetId)) targets.set(targetId, element);
        }
        const anchorTarget = targets.get(id) ?? tile;
        let anchorReadable: boolean | undefined;
        for (const {
          pluginEvent: { eventId },
        } of group.members.slice(1)) {
          const memberTarget = targets.get(eventId);
          if (memberTarget) {
            // The receipt guard falls back to the member's own bounds without rescanning the tile.
            tiles.set(eventId, memberTarget);
          } else {
            // A unified card does not expose each member. Wait for its trailing edge.
            if (anchorReadable === undefined && bounds) {
              const rect = anchorTarget.getBoundingClientRect();
              anchorReadable =
                rect.bottom > rect.top &&
                rect.bottom > bounds.top &&
                rect.bottom <= bounds.bottom + 1;
            }
            if (anchorReadable) tiles.set(eventId, anchorTarget);
            else tiles.delete(eventId);
          }
        }
      }
      return tiles;
    },
  });
};
