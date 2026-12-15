import { RelationType, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import to from 'await-to-js';
import { hydrateLoadedEvent } from '../../event-store/cache/useRoomEvent';
import { isThreadHistoryUnavailable } from '../../event-store/engine/threadRelationsFetcher';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { findThreadRoom } from '../../event-store/threads/threadRouteUtils';
import {
  getThreadRootCandidate,
  isVisibleThreadReplyEvent,
} from '../../event-store/threads/threadUtils';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { isClientClosed } from '../../matrix/client/closeClient';
import { isRecord } from '../../lib/isRecord';
import type { ThreadTargetCommands } from './threadSessionTypes';

export const createThreadOpenTargetSession = ({
  eventId,
  isCurrentThreadOpen,
  isForkDraft,
  mx,
  notifyEventsChanged,
  onThreadLoadError,
  room,
  showDetachedTarget,
  targets,
  threadId,
}: {
  eventId?: string;
  isCurrentThreadOpen: () => boolean;
  isForkDraft?: boolean;
  mx: MatrixClient;
  notifyEventsChanged: () => void;
  onThreadLoadError?: (threadId: string) => void;
  room: Room;
  showDetachedTarget: (event: MatrixEvent | undefined) => void;
  targets: Pick<ThreadTargetCommands, 'queue'>;
  threadId: string;
}) => {
  const targetId = eventId === threadId ? undefined : eventId;
  const queue = (id: string) => targets.queue({ threadId, eventId: id, highlight: true });
  let ownedTarget: MatrixEvent | undefined;
  let stopOfflineRoot: (() => void) | undefined;

  const canShowDetached = (id: string) => {
    if (!isCurrentThreadOpen() || isForkDraft || getThreadRootCandidate(room, threadId))
      return false;
    const thread = room.getThread(threadId);
    if (thread && getThreadTimelineEvents(thread).some((event) => event.getId() === id))
      return false;
    return (findThreadRoom(mx.getRooms(), threadId)?.roomId ?? room.roomId) === room.roomId;
  };

  // Verify the reply independently of the absent root, before the SDK mapper can reuse a copy.
  const showVerifiedTarget = async (id: string) => {
    if (!canShowDetached(id)) return false;
    const [error, raw] = await to(mx.fetchRoomEvent(room.roomId, id));
    if (error || !isCurrentThreadOpen() || raw?.event_id !== id || raw.room_id !== room.roomId)
      return false;
    const relation: unknown = raw.content?.['m.relates_to'];
    if (
      raw.state_key !== undefined ||
      raw.unsigned?.redacted_because ||
      !isRecord(relation) ||
      relation.rel_type !== RelationType.Thread ||
      relation.event_id !== threadId
    )
      return false;
    const [hydrateError, target] = await to(hydrateLoadedEvent(mx, raw));
    if (hydrateError || !canShowDetached(id)) return false;
    if (target.threadRootId !== threadId || !isVisibleThreadReplyEvent(target, room)) return false;
    const sender = target.getSender();
    if (sender && mx.isUserIgnored(sender)) return false;

    // Let sync redact this reply without putting it on a timeline or creating a thread.
    const wasKnown = room.getKnownEvent(id);
    const reply = room.addKnownEvent(target);
    if (!wasKnown && room.getKnownEvent(id) === reply) ownedTarget = reply;
    if (reply.isRedacted()) return false;
    showDetachedTarget(reply);
    return true;
  };

  return {
    showOfflineRoot() {
      if (eventId !== threadId || !canShowDetached(threadId) || isClientClosed(mx)) return;
      const index = threadLinkIndex(mx);
      const endpoint = { roomId: room.roomId, threadId };
      if (!index.locate(room.roomId, threadId, threadId)) return;
      const root = index.root(endpoint);
      if (!root) return;
      // A point-read anchor may render for this visit but never joins SDK or cache history.
      stopOfflineRoot?.();
      stopOfflineRoot = index.subscribe(() => {
        if (!isCurrentThreadOpen() || (index.root(endpoint) === root && !isClientClosed(mx)))
          return;
        stopOfflineRoot?.();
        showDetachedTarget(undefined);
      });
      showDetachedTarget(root);
    },
    onHistoryUnavailable: async (reportMissing: boolean) => {
      const shown = targetId && (await showVerifiedTarget(targetId));
      if (!isCurrentThreadOpen()) return;
      if (shown) queue(targetId);
      else if (reportMissing) onThreadLoadError?.(threadId);
    },
    load: async () => {
      if (!targetId) return;
      const timelineSet = room.getThread(threadId)?.getUnfilteredTimelineSet();
      if (timelineSet) {
        const [error] = await to(mx.getEventTimeline(timelineSet, targetId));
        if (!isCurrentThreadOpen()) return;
        if (!error) notifyEventsChanged();
        else if (isThreadHistoryUnavailable(error)) await showVerifiedTarget(targetId);
      }
      if (isCurrentThreadOpen()) queue(targetId);
    },
    cleanup: () => {
      stopOfflineRoot?.();
      if (ownedTarget && targetId && room.getKnownEvent(targetId) === ownedTarget)
        room.forgetKnownEvent(targetId);
    },
  };
};
