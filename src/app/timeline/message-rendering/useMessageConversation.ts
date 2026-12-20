import { useMemo } from 'react';
import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { isThreadRowSideband } from '../../event-store/threads/threadUtils';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { getTimelineMessageKind } from '../../event-store/timeline/timelineRowTypes';
import { getEditedEvent, getLatestMessageContent, reactionOrEditEvent } from '../../matrix/room';
import type { MessageConversation } from '../../plugins/messageDecoration';
import { isPluginEnabled, usePluginClientConfig } from '../../plugins/pluginConfig';
import { registeredPlugins } from '../../plugins/registry';

type ConversationSource = { threadId?: string; room?: Pick<Room, 'getThread'> };
type EditRelations = Pick<EventTimelineSet, 'relations'>;

/** Index once in loaded timeline order, independent of folds, viewport and display order. */
export function indexMessageConversations(
  events: readonly MatrixEvent[],
  timelineSet?: EditRelations,
  { threadId, room }: ConversationSource = {}
) {
  const latest = new Map<string | undefined, string>();
  // Seed thread roots so a root also belongs to its thread when the SDK hasn't attached it yet.
  const roots = new Set(events.flatMap((event) => event.threadRootId ?? []));
  const scope = (event: MatrixEvent, eventId: string) =>
    threadId ??
    event.threadRootId ??
    (event.isThreadRoot || roots.has(eventId) ? eventId : undefined);
  const confirmedMessageId = (event: MatrixEvent, relations?: EditRelations) => {
    const id = event.getId();
    const kind = getTimelineMessageKind(event.getType());
    if (
      !isConfirmedMatrixEventId(id) ||
      event.status ||
      event.isRedacted() ||
      !kind ||
      kind === 'approval' ||
      reactionOrEditEvent(event)
    )
      return;
    // A streaming notice can become an answer through an edit, but keeps the original row's place.
    if (
      kind === 'message' &&
      getLatestMessageContent(event, getEditedEvent(id, event, relations)).msgtype === 'm.notice'
    )
      return;
    return id;
  };
  for (const event of events) {
    const id = confirmedMessageId(event, timelineSet);
    if (id) latest.set(scope(event, id), id);
  }
  // Threads can show a listed root outside the room history, so resolve only requested threads.
  const sdkThreads = new Map<string, { latestReplyId?: string } | undefined>();
  return (event: MatrixEvent, eventId: string): MessageConversation => {
    const root = scope(event, eventId);
    const target = root ?? eventId;
    if (room && !sdkThreads.has(target)) {
      const thread = room.getThread(target);
      const relations = thread?.getUnfilteredTimelineSet();
      const reply =
        thread &&
        getThreadTimelineEvents(thread).findLast(
          (candidate) =>
            candidate.getId() !== target &&
            !isThreadRowSideband(candidate, thread.room) &&
            confirmedMessageId(candidate, relations) !== undefined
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
  { threadId, room }: ConversationSource
) {
  const config = usePluginClientConfig();
  const enabled = registeredPlugins.some(
    ({ id, messageDecoration }) => messageDecoration?.length && isPluginEnabled(config, id)
  );
  return useMemo(() => {
    // The SDK can apply a replacement or decrypt a row without changing the window array.
    void rowDataRevision;
    return enabled ? indexMessageConversations(events, timelineSet, { threadId, room }) : undefined;
  }, [enabled, events, timelineSet, rowDataRevision, threadId, room]);
}
