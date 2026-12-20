import { useMemo } from 'react';
import type { EventTimelineSet, MatrixEvent } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { getTimelineMessageKind } from '../../event-store/timeline/timelineRowTypes';
import { getEditedEvent, getLatestMessageContent, reactionOrEditEvent } from '../../matrix/room';
import type { MessageConversation } from '../../plugins/messageDecoration';
import { isPluginEnabled, usePluginClientConfig } from '../../plugins/pluginConfig';
import { registeredPlugins } from '../../plugins/registry';

/** Index once in loaded timeline order, independent of folds, viewport and display order. */
export function indexMessageConversations(
  events: readonly MatrixEvent[],
  timelineSet?: Pick<EventTimelineSet, 'relations'>,
  threadId?: string
) {
  const latest = new Map<string | undefined, string>();
  // Seed thread roots so a root also belongs to its thread when the SDK hasn't attached it yet.
  const roots = new Set(events.flatMap((event) => event.threadRootId ?? []));
  const scope = (event: MatrixEvent, eventId: string) =>
    threadId ??
    event.threadRootId ??
    (event.isThreadRoot || roots.has(eventId) ? eventId : undefined);
  for (const event of events) {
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
      continue;
    // A streaming notice can become an answer through an edit, but keeps the original row's place.
    if (
      kind === 'message' &&
      getLatestMessageContent(event, getEditedEvent(id, event, timelineSet)).msgtype === 'm.notice'
    )
      continue;
    latest.set(scope(event, id), id);
  }
  return (event: MatrixEvent, eventId: string): MessageConversation => {
    const root = scope(event, eventId);
    const latestEventId = latest.get(root) ?? eventId;
    return { threadId: root, latestEventId, isLatestInConversation: eventId === latestEventId };
  };
}

export function useMessageConversation(
  events: readonly MatrixEvent[],
  timelineSet: EventTimelineSet,
  rowDataRevision: unknown,
  threadId?: string
) {
  const config = usePluginClientConfig();
  const enabled = registeredPlugins.some(
    ({ id, messageDecoration }) => messageDecoration?.length && isPluginEnabled(config, id)
  );
  return useMemo(() => {
    // The SDK can apply a replacement or decrypt a row without changing the window array.
    void rowDataRevision;
    return enabled ? indexMessageConversations(events, timelineSet, threadId) : undefined;
  }, [enabled, events, timelineSet, rowDataRevision, threadId]);
}
