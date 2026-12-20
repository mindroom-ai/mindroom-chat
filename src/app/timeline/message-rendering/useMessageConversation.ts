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
import { readAgentNotice, readResolvedAgentNotice } from '../../matrix/protocol/agentNotices';
import { isTrustedMindroomAgent, roomTrustContextFor } from '../../matrix/protocol/agentTrustStore';
import { isAiRunStreaming, readReplyPhase } from '../../matrix/protocol/aiRun';
import { isThinkingPlaceholderBody } from '../../matrix/protocol/thinkingPlaceholder';
import { isThreadSummaryContent } from '../../matrix/protocol/threadSummary';
import { isTranscribingPlaceholder } from '../../matrix/protocol/transcribingPlaceholder';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { isModelPickerCommand, readModelChangePair } from '../../messages/modelChanges';
import { MODEL_RESULT } from '../../models/modelProtocol';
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
type ReadContent = (event: MatrixEvent) => Record<string, unknown>;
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
  const byRoot = new Map<string, MatrixEvent[]>();
  const roomRows = new Map<string, MatrixEvent>();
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
  const readContent = (event: MatrixEvent, relations: EditRelations | undefined) =>
    getLatestMessageContent(event, getEditedEvent(event.getId()!, event, relations));
  const fromAgent = (sender: string | undefined, roomId?: string) =>
    isTrustedMindroomAgent(sender, room?.myUserId, roomTrustContextFor(roomId, room));
  const isEligible = (
    event: MatrixEvent,
    getContent: ReadContent,
    findCommand?: (id: string) => MatrixEvent | undefined
  ): boolean => {
    const kind = getTimelineMessageKind(event.getType());
    if (
      !confirmedEventId(event) ||
      !kind ||
      kind === 'approval' ||
      !isRenderableEvent(event, room, undefined, ignoredUsersSet, false, false, false, true) ||
      isThreadRowSideband(event, room)
    )
      return false;
    // Polls and other native rows do not consume message-body protocol metadata.
    if (event.getType() !== 'm.room.message') return true;
    // A streaming notice can become an answer through an edit, but keeps the original row's place.
    const content = getContent(event);
    if (isThreadSummaryContent(content) || isModelPickerCommand(event, content)) return false;
    if (!fromAgent(event.getSender(), event.getRoomId())) return true;
    const phase = readReplyPhase(content);
    return !(
      readAgentNotice(content, event.getTs()) ||
      readResolvedAgentNotice(content) ||
      (content.msgtype === 'm.notice' &&
        (phase === 'live' || phase === 'paused' || isAiRunStreaming(content))) ||
      (content.msgtype === 'm.text' &&
        (isTranscribingPlaceholder(content) ||
          (isAiRunStreaming(content) && isThinkingPlaceholderBody(content)))) ||
      (findCommand &&
        MODEL_RESULT in content &&
        readModelChangePair(event, findCommand, getContent, ignoredUsersSet, fromAgent)?.result
          .status === 'applied')
    );
  };
  for (const event of events) {
    const id = event.getId();
    if (!id) continue;
    const root = scope(event, id);
    if (!root) {
      roomRows.set(id, event);
      continue;
    }
    const loaded = byRoot.get(root);
    if (loaded) loaded.push(event);
    else byRoot.set(root, [event]);
  }
  const roomEligible = (event: MatrixEvent) =>
    isEligible(event, (row) => readContent(row, timelineSet));
  const latestRoomId = [...roomRows.values()].findLast(roomEligible)?.getId();
  // Resolve only requested roots, including listed roots outside the room's own timeline.
  const threads = new Map<string, ReturnType<typeof resolveThread>>();
  function resolveThread(root: string) {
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
    const getContent: ReadContent = (row) =>
      readContent(row, sdkEvents.has(row) ? relations : timelineSet);
    const eligible = (row: MatrixEvent) =>
      isEligible(row, getContent, (id) => {
        const command = byId.get(id);
        return confirmedEventId(command) ? command : undefined;
      });
    let last: MatrixEvent | undefined;
    for (const candidate of byId.values()) {
      if ((!last || compareThreadRenderOrder(last, candidate, root) < 0) && eligible(candidate))
        last = candidate;
    }
    return { byId, eligible, latestId: last?.getId() };
  }
  return (event: MatrixEvent, eventId: string): MessageConversation | undefined => {
    if (loadedThreadIds && !loadedThreadIds.has(eventId)) return undefined;
    const root = scope(event, eventId);
    let latest: string | undefined;
    if (root) {
      let thread = threads.get(root);
      if (!thread) {
        thread = resolveThread(root);
        threads.set(root, thread);
      }
      if (!thread.eligible(thread.byId.get(eventId) ?? event)) return undefined;
      latest = thread.latestId;
    } else {
      if (!roomEligible(roomRows.get(eventId) ?? event)) return undefined;
      latest = latestRoomId;
    }
    const latestEventId = latest ?? eventId;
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
