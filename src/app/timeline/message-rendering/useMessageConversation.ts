import { useMemo } from 'react';
import type { EventTimeline, EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { confirmedEventId } from '../../event-store/threads/threadRouteUtils';
import {
  compareThreadRenderOrder,
  pickPreferredThreadRenderEvent,
} from '../../event-store/threads/threadRenderUtils';
import { isThreadRowSideband } from '../../event-store/threads/threadUtils';
import { getHistoryReplies } from '../../event-store/timeline/classicHistoryReplies';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { isRenderableEvent } from '../../event-store/timeline/roomTimelineEvents';
import { getTimelineMessageKind } from '../../event-store/timeline/timelineRowTypes';
import { readAgentNotice } from '../../matrix/protocol/agentNotices';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { isRoomOwnerUserId } from '../../matrix/protocol/roomAgentTrust';
import { isAiRunStreaming, readReplyPhase } from '../../matrix/protocol/aiRun';
import { isThinkingPlaceholderBody } from '../../matrix/protocol/thinkingPlaceholder';
import { isThreadSummaryContent } from '../../matrix/protocol/threadSummary';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import {
  MODEL_RESULT,
  MODEL_SELECTION,
  isModelPickerSelection,
  parseModelSelectionResult,
} from '../../models/modelProtocol';
import type { MessageConversation } from '../../plugins/messageDecoration';
import { isPluginEnabled, usePluginClientConfig } from '../../plugins/pluginConfig';
import { registeredPlugins } from '../../plugins/registry';

type ConversationSource = {
  threadId?: string;
  room?: Room;
  includeSdkThreads?: boolean;
  historyTimelines?: EventTimeline[];
  ignoredUsersSet?: ReadonlySet<string>;
};
type EditRelations = Pick<EventTimelineSet, 'relations'>;
const NO_IGNORED_USERS: ReadonlySet<string> = new Set();

/** Index once in loaded timeline order, independent of folds, viewport and display order. */
export function indexMessageConversations(
  events: readonly MatrixEvent[],
  timelineSet?: EditRelations,
  {
    threadId,
    room,
    includeSdkThreads = true,
    historyTimelines,
    ignoredUsersSet = NO_IGNORED_USERS,
  }: ConversationSource = {}
) {
  const byRoot = new Map<string | undefined, MatrixEvent[]>();
  // A detached thread permalink can render a row without adding it to the loaded thread history.
  const loadedThreadIds = threadId ? new Set(events.map((event) => event.getId())) : undefined;
  // Seed thread roots so a root also belongs to its thread when the SDK hasn't attached it yet.
  const roots = new Set(events.flatMap((event) => event.threadRootId ?? []));
  const historyByRoot = new Map<string, MatrixEvent[]>();
  for (const reply of getHistoryReplies(historyTimelines ?? [])) {
    const root = reply.threadRootId;
    if (!root) continue;
    const retained = historyByRoot.get(root);
    if (retained) retained.push(reply);
    else historyByRoot.set(root, [reply]);
  }
  const sdkThread = (id: string) => (includeSdkThreads ? room?.getThread(id) : undefined);
  const scope = (event: MatrixEvent, eventId: string) =>
    threadId ??
    event.threadRootId ??
    (event.isThreadRoot || roots.has(eventId) || historyByRoot.has(eventId) || sdkThread(eventId)
      ? eventId
      : undefined);
  const confirmedMessageId = (event: MatrixEvent, relations?: EditRelations, owner?: Room) => {
    const id = confirmedEventId(event);
    const kind = getTimelineMessageKind(event.getType());
    if (
      !id ||
      !kind ||
      kind === 'approval' ||
      !isRenderableEvent(event, owner, undefined, ignoredUsersSet, false, false, false, true) ||
      isThreadRowSideband(event, owner)
    )
      return;
    // A streaming notice can become an answer through an edit, but keeps the original row's place.
    if (kind === 'message') {
      const content = getLatestMessageContent(event, getEditedEvent(id, event, relations));
      const original = event.getOriginalContent();
      if (
        isThreadSummaryContent(content) ||
        (original.msgtype === 'm.text' && isModelPickerSelection(original[MODEL_SELECTION]))
      )
        return;
      const sender = event.getSender();
      if (owner && isTrustedMindroomAgent(sender, owner.myUserId, owner)) {
        if (MODEL_RESULT in content && isRoomOwnerUserId(owner, sender)) {
          const result = parseModelSelectionResult(content[MODEL_RESULT]);
          const relation = event.getRelation();
          if (
            result?.status === 'applied' &&
            result.runtime_user_id === sender &&
            result.room_id === event.getRoomId() &&
            result.room_id === owner.roomId &&
            relation?.rel_type === 'm.thread' &&
            result.thread_id &&
            result.thread_id === relation.event_id &&
            result.command_event_id !== id
          )
            return;
        }
        const phase = readReplyPhase(content);
        if (
          readAgentNotice(content, event.getTs()) ||
          (content.msgtype === 'm.notice' &&
            (phase === 'live' || phase === 'paused' || isAiRunStreaming(content))) ||
          (content.msgtype === 'm.text' &&
            isAiRunStreaming(content) &&
            isThinkingPlaceholderBody(content))
        )
          return;
      }
    }
    return id;
  };
  for (const event of events) {
    const id = event.getId();
    if (!id) continue;
    const root = scope(event, id);
    const loaded = byRoot.get(root);
    if (loaded) loaded.push(event);
    else byRoot.set(root, [event]);
  }
  const latestRoomId = byRoot
    .get(undefined)
    ?.findLast((event) => confirmedMessageId(event, timelineSet, room))
    ?.getId();
  // Resolve only requested roots, including listed roots outside the room's own timeline.
  const threads = new Map<string, string | undefined>();
  return (event: MatrixEvent, eventId: string): MessageConversation | undefined => {
    if (loadedThreadIds && !loadedThreadIds.has(eventId)) return undefined;
    const root = scope(event, eventId);
    if (root && !threads.has(root)) {
      const thread = sdkThread(root);
      const relations = thread?.getUnfilteredTimelineSet();
      const sdkEvents = new Set(thread ? getThreadTimelineEvents(thread) : []);
      const retained = historyByRoot.get(root);
      const loaded = byRoot.get(root);
      const byId = new Map<string, MatrixEvent>();
      for (const source of [sdkEvents, loaded, retained]) {
        for (const candidate of source ?? []) {
          const id = candidate.getId();
          if (!id) continue;
          const before = byId.get(id);
          byId.set(id, before ? pickPreferredThreadRenderEvent(before, candidate) : candidate);
        }
      }
      let last: MatrixEvent | undefined;
      for (const candidate of byId.values()) {
        if (
          (!last || compareThreadRenderOrder(last, candidate, root) < 0) &&
          confirmedMessageId(candidate, sdkEvents.has(candidate) ? relations : timelineSet, room)
        )
          last = candidate;
      }
      threads.set(root, last?.getId());
    }
    const latestEventId = (root ? threads.get(root) : latestRoomId) ?? eventId;
    return {
      threadId: root,
      latestEventId,
      isLatestInConversation: eventId === latestEventId,
    };
  };
}

export function useMessageConversation(
  events: readonly MatrixEvent[],
  timelineSet: EventTimelineSet,
  rowDataRevision: unknown,
  { threadId, room, includeSdkThreads, historyTimelines, ignoredUsersSet }: ConversationSource
) {
  const config = usePluginClientConfig();
  const enabled = registeredPlugins.some(
    ({ id, messageDecoration }) => messageDecoration?.length && isPluginEnabled(config, id)
  );
  return useMemo(() => {
    // The SDK can apply a replacement or decrypt a row without changing the window array.
    void rowDataRevision;
    if (!enabled) return undefined;
    return indexMessageConversations(events, timelineSet, {
      threadId,
      room,
      includeSdkThreads,
      historyTimelines,
      ignoredUsersSet,
    });
  }, [
    enabled,
    events,
    timelineSet,
    rowDataRevision,
    threadId,
    room,
    includeSdkThreads,
    historyTimelines,
    ignoredUsersSet,
  ]);
}
