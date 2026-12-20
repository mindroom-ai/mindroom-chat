import {
  RelationType,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedThreadEvent,
} from '../../event-store/cache/eventRepository';
import { hydrateLoadedEvent } from '../../event-store/cache/useRoomEvent';
import { isThreadHistoryUnavailable } from '../../event-store/engine/threadRelationsFetcher';
import { findThreadRoom } from '../../event-store/threads/threadRouteUtils';
import {
  getThreadRootCandidate,
  isVisibleThreadReplyEvent,
} from '../../event-store/threads/threadUtils';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { isRecord } from '../../lib/isRecord';
import { registerScopedKnownEvent, watchScopedKnownEvent } from '../../matrix/scopedKnownEvent';
import type { ThreadTargetCommands } from './threadSessionTypes';

export const createThreadOpenTargetSession = ({
  canQueueTarget = () => true,
  eventId,
  isCurrentThreadOpen,
  isForkDraft,
  mx,
  notifyEventsChanged,
  onThreadLoadError,
  readRows,
  room,
  sessionId,
  showDetachedTarget,
  targets,
  threadId,
}: {
  canQueueTarget?: () => boolean;
  eventId?: string;
  isCurrentThreadOpen: () => boolean;
  isForkDraft?: boolean;
  mx: MatrixClient;
  notifyEventsChanged: () => void;
  onThreadLoadError?: (threadId: string) => void;
  readRows: () => MatrixEvent[];
  room: Room;
  sessionId?: string;
  showDetachedTarget: (event: MatrixEvent, withdraw?: boolean) => void;
  targets: ThreadTargetCommands;
  threadId: string;
}) => {
  const targetId = eventId === threadId ? undefined : eventId;
  const lease = sessionId && captureCacheStoreWriteLease(sessionId, room.roomId);
  const leased = () => !lease || isCacheStoreWriteLeaseCurrent(lease);
  const canQueue = () => isCurrentThreadOpen() && canQueueTarget();
  const queue = (id: string) => {
    if (canQueue()) targets.queue({ threadId, eventId: id, highlight: true });
  };
  let releaseTarget: (() => void) | undefined;
  let unwatch: (() => void) | undefined;

  const canShowDetached = (id: string) => {
    if (!isCurrentThreadOpen() || isForkDraft || getThreadRootCandidate(room, threadId))
      return false;
    const thread = room.getThread(threadId);
    if (thread && getThreadTimelineEvents(thread).some((event) => event.getId() === id))
      return false;
    return (findThreadRoom(mx.getRooms(), threadId)?.roomId ?? room.roomId) === room.roomId;
  };

  const isVisibleTarget = (event: MatrixEvent) => {
    const sender = event.getSender();
    return (
      event.getId() === targetId &&
      event.getRoomId() === room.roomId &&
      event.threadRootId === threadId &&
      isVisibleThreadReplyEvent(event, room) &&
      (!sender || !mx.isUserIgnored(sender))
    );
  };
  const showVerifiedReply = async (
    id: string,
    raw: Partial<IEvent>,
    stillCurrent: () => boolean
  ) => {
    if (!leased() || !stillCurrent() || raw.event_id !== id || raw.room_id !== room.roomId)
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
    if (hydrateError || !leased() || !stillCurrent() || !isVisibleTarget(target)) return false;

    // Let sync redact this reply without putting it on a timeline or creating a thread.
    const { event: reply, release } = registerScopedKnownEvent(room, target);
    releaseTarget = release ?? releaseTarget;
    if (!isVisibleTarget(reply)) return false;
    showDetachedTarget(reply);
    unwatch?.();
    unwatch = watchScopedKnownEvent(room, reply, (_, placed) => {
      if (!isCurrentThreadOpen()) return;
      const pending = targets.getPending();
      if (!placed && pending?.eventId === id) targets.discard(pending.requestId);
      showDetachedTarget(reply, true);
    });
    return leased() && (room.getKnownEvent(id) === reply || !!room.findTimelineEventById(id));
  };

  const showVerifiedTarget = async (id: string) => {
    if (!canShowDetached(id)) return false;
    const [error, raw] = await to(mx.fetchRoomEvent(room.roomId, id));
    return !error && !!raw && showVerifiedReply(id, raw, () => canShowDetached(id));
  };

  return {
    loadCached: async () => {
      if (!targetId || !canQueue()) return;
      if (readRows().some(isVisibleTarget)) return queue(targetId);
      const canShowSavedReply = () =>
        canQueue() && !isForkDraft && room.getMyMembership() === 'join';
      if (!sessionId || !canShowSavedReply()) return;
      const raw = await loadCachedThreadEvent(sessionId, room.roomId, threadId, targetId);
      // A saved reply outside the render window is a permalink row, not thread coverage.
      if (
        raw &&
        (await showVerifiedReply(
          targetId,
          { ...raw, room_id: raw.room_id ?? room.roomId },
          canShowSavedReply
        ))
      )
        queue(targetId);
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
      if (timelineSet && targetId !== threadId) {
        const [error] = await to(mx.getEventTimeline(timelineSet, targetId));
        if (!isCurrentThreadOpen()) return;
        if (!error) notifyEventsChanged();
        else if (isThreadHistoryUnavailable(error) && (await showVerifiedTarget(targetId)))
          return queue(targetId);
      }
      if (readRows().some(isVisibleTarget)) queue(targetId);
    },
    cleanup: () => {
      unwatch?.();
      releaseTarget?.();
    },
  };
};
