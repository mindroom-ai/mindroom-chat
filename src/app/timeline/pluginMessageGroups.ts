import type { VirtualItem } from '@tanstack/react-virtual';
import { useMemo } from 'react';
import { EventStatus, type EventTimelineSet, type MatrixEvent } from 'matrix-js-sdk';
import type { ClientConfig } from '../config/useClientConfig';
import { getFinishingEdit } from '../event-store/threads/streamFinish';
import { getKnownThreadReplyCount } from '../event-store/threads/threadRecord';
import {
  getEventElementById,
  shouldRenderUnreadDividerAt,
} from '../event-store/timeline/timelineScrollUtils';
import {
  getTimelineMessageKind,
  isRowlessTimelineEvent,
} from '../event-store/timeline/timelineRowTypes';
import { isAwaitingDecryption } from '../matrix/decryptionWaits';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import { readReplyPhase } from '../matrix/protocol/aiRun';
import {
  getEditedEvent,
  getEventReactions,
  getLatestMessageContent,
  hasUndecryptedNewerEdit,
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
  isFoldBreak?: (event: MatrixEvent) => boolean;
  isQuietMarker?: (event: MatrixEvent) => boolean;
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
  const hiddenEventIds = new Set<string>();
  let run: Member[] = [];
  let active: { matched: MatchedRenderer; key: string; prefix?: string } | undefined;
  const flush = () => {
    if (run.length === 0) return;
    const [head, second, ...tail] = run;
    const matched = active?.matched;
    if (head && second && matched?.renderer.group) {
      const anchorId = head.pluginEvent.eventId;
      byAnchor.set(anchorId, {
        members: [head, second, ...tail],
        Component: matched.renderer.group.Component,
        tag: matched.tag,
        contentKey: JSON.stringify(
          run.map(({ pluginEvent: { eventId, content } }) => [eventId, content])
        ),
      });
      for (const member of run) {
        if (member === head) continue;
        const { eventId } = member.pluginEvent;
        hiddenEventIds.add(eventId);
        anchorByTail.set(eventId, anchorId);
      }
    }
    run = [];
    active = undefined;
  };
  let prevRenderedEventAbsoluteIndex: number | undefined;
  rows.events.forEach((event, index) => {
    const eventId = event.getId();
    if (!eventId) return;
    const foldBreak = rows.isFoldBreak?.(event);
    if (
      !foldBreak &&
      (isRowlessTimelineEvent(event) ||
        rows.workflowRunShelves?.hiddenEventIds.has(eventId) ||
        rows.isHidden(event))
    )
      return;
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
    const isAgentSender = isMindroomAgentUserIdForViewer(sender, rows.viewerId);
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
      roomId: event.getRoomId() ?? rows.roomId,
      content: isAgentSender ? withWarmupActivity(content) : content,
    };
    const matched = pickRenderer(config, pluginEvent, rows.viewerId);
    const key = matched && readRendererGroupKey(matched, pluginEvent);
    if (!matched || key === undefined) return flush();
    const prefix = forkPrefixThreadId(event, eventId, rows.forkPrefixEventIds);
    const previous = run.at(-1);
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
    active ??= { matched, key, prefix };
    run.push({ event, pluginEvent, timelineSet });
  });
  flush();
  return byAnchor.size ? { byAnchor, anchorByTail, hiddenEventIds } : NO_PLUGIN_GROUPS;
};

export const usePluginGroupPlan = (rows: GroupRows, enabled: boolean): PluginMessageGroupPlan => {
  const config = usePluginClientConfig();
  return useMemo(() => planPluginMessageGroups(rows, config, enabled), [config, enabled, rows]);
};

/** Turn detection uses normalized plugin content, including that of absorbed tails. */
export const createGroupedTurnContentLookup = (
  getRowContent: (event: MatrixEvent) => Record<string, unknown>,
  plan: PluginMessageGroupPlan
): typeof getRowContent => {
  if (plan.byAnchor.size === 0) return getRowContent;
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
  plan: PluginMessageGroupPlan,
  scrollElement: HTMLElement | null
): T => {
  if (plan.byAnchor.size === 0) return virtualizer;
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
        const anchorTarget = getEventElementById(tile, id) ?? tile;
        let anchorReadable: boolean | undefined;
        for (const {
          pluginEvent: { eventId },
        } of group.members.slice(1)) {
          if (getEventElementById(tile, eventId)) {
            tiles.set(eventId, tile);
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
