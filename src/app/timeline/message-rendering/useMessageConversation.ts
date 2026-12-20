import { useMemo } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { reactionOrEditEvent } from '../../matrix/room';
import type { MessageConversation } from '../../plugins/messageDecoration';
import { isPluginEnabled, usePluginClientConfig } from '../../plugins/pluginConfig';
import { registeredPlugins } from '../../plugins/registry';

/** Index once in loaded timeline order, independent of folds, viewport and display order. */
export function indexMessageConversations(events: readonly MatrixEvent[], threadId?: string) {
  const latest = new Map<string | undefined, string>();
  // Seed thread roots so a root also belongs to its thread when the SDK hasn't attached it yet.
  const roots = new Set(events.flatMap((event) => event.threadRootId ?? []));
  const scope = (event: MatrixEvent, eventId: string) =>
    threadId ??
    event.threadRootId ??
    (event.isThreadRoot || roots.has(eventId) ? eventId : undefined);
  for (const event of events) {
    const id = event.getId();
    if (
      !isConfirmedMatrixEventId(id) ||
      event.status ||
      event.isRedacted() ||
      event.getType() !== 'm.room.message' ||
      reactionOrEditEvent(event) ||
      event.getOriginalContent().msgtype === 'm.notice'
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

export function useMessageConversation(events: readonly MatrixEvent[], threadId?: string) {
  const config = usePluginClientConfig();
  const enabled = registeredPlugins.some(
    ({ id, messageDecoration }) => messageDecoration?.length && isPluginEnabled(config, id)
  );
  return useMemo(
    () => (enabled ? indexMessageConversations(events, threadId) : undefined),
    [enabled, events, threadId]
  );
}
