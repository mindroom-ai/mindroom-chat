import { useMemo } from 'react';
import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { confirmedEventId } from '../../event-store/threads/threadRouteUtils';
import { isThreadRowSideband } from '../../event-store/threads/threadUtils';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { getTimelineMessageKind } from '../../event-store/timeline/timelineRowTypes';
import { readAgentNotice } from '../../matrix/protocol/agentNotices';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { readReplyPhase } from '../../matrix/protocol/aiRun';
import { isThreadSummaryContent } from '../../matrix/protocol/threadSummary';
import { getEditedEvent, getLatestMessageContent, reactionOrEditEvent } from '../../matrix/room';
import type { MessageConversation } from '../../plugins/messageDecoration';
import { isPluginEnabled, usePluginClientConfig } from '../../plugins/pluginConfig';
import { registeredPlugins } from '../../plugins/registry';

type ConversationSource = { threadId?: string; room?: Room; includeSdkThreads?: boolean };
type EditRelations = Pick<EventTimelineSet, 'relations'>;

/** Index once in loaded timeline order, independent of folds, viewport and display order. */
export function indexMessageConversations(
  events: readonly MatrixEvent[],
  timelineSet?: EditRelations,
  { threadId, room, includeSdkThreads = true }: ConversationSource = {}
) {
  const latest = new Map<string | undefined, string>();
  // Seed thread roots so a root also belongs to its thread when the SDK hasn't attached it yet.
  const roots = new Set(events.flatMap((event) => event.threadRootId ?? []));
  const scope = (event: MatrixEvent, eventId: string) =>
    threadId ??
    event.threadRootId ??
    (event.isThreadRoot || roots.has(eventId) ? eventId : undefined);
  const confirmedMessageId = (event: MatrixEvent, relations?: EditRelations, owner?: Room) => {
    const id = confirmedEventId(event);
    const kind = getTimelineMessageKind(event.getType());
    if (
      !id ||
      !kind ||
      kind === 'approval' ||
      reactionOrEditEvent(event) ||
      isThreadRowSideband(event, owner)
    )
      return;
    // A streaming notice can become an answer through an edit, but keeps the original row's place.
    if (kind === 'message') {
      const content = getLatestMessageContent(event, getEditedEvent(id, event, relations));
      if (isThreadSummaryContent(content)) return;
      if (
        content.msgtype === 'm.notice' &&
        owner &&
        isTrustedMindroomAgent(event.getSender(), owner.myUserId, owner)
      ) {
        const phase = readReplyPhase(content);
        if (phase === 'live' || phase === 'paused' || readAgentNotice(content, event.getTs()))
          return;
      }
    }
    return id;
  };
  for (const event of events) {
    const id = confirmedMessageId(event, timelineSet, room);
    if (id) latest.set(scope(event, id), id);
  }
  // Threads can show a listed root outside the room history, so resolve only requested threads.
  const sdkThreads = new Map<string, { latestReplyId?: string } | undefined>();
  return (event: MatrixEvent, eventId: string): MessageConversation => {
    const root = scope(event, eventId);
    const target = root ?? eventId;
    if (includeSdkThreads && room && !sdkThreads.has(target)) {
      const thread = room.getThread(target);
      const relations = thread?.getUnfilteredTimelineSet();
      const reply =
        thread &&
        getThreadTimelineEvents(thread).findLast(
          (candidate) =>
            candidate.getId() !== target &&
            confirmedMessageId(candidate, relations, thread.room) !== undefined
        );
      sdkThreads.set(target, thread ? { latestReplyId: reply?.getId() } : undefined);
    }
    const sdkThread = sdkThreads.get(target);
    const conversationRoot = root ?? (sdkThread ? target : undefined);
    const latestEventId = sdkThread?.latestReplyId ?? latest.get(conversationRoot) ?? eventId;
    return {
      threadId: conversationRoot,
      latestEventId,
      isLatestInConversation: eventId === latestEventId,
    };
  };
}

export function useMessageConversation(
  events: readonly MatrixEvent[],
  timelineSet: EventTimelineSet,
  rowDataRevision: unknown,
  { threadId, room, includeSdkThreads }: ConversationSource
) {
  const config = usePluginClientConfig();
  const enabled = registeredPlugins.some(
    ({ id, messageDecoration }) => messageDecoration?.length && isPluginEnabled(config, id)
  );
  return useMemo(() => {
    // The SDK can apply a replacement or decrypt a row without changing the window array.
    void rowDataRevision;
    return enabled
      ? indexMessageConversations(events, timelineSet, { threadId, room, includeSdkThreads })
      : undefined;
  }, [enabled, events, timelineSet, rowDataRevision, threadId, room, includeSdkThreads]);
}
