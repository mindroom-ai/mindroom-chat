import {
  ConnectionError,
  MatrixError,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import {
  readDetachedCachedEvent,
  resolveIndexedServerRevision,
} from '../../event-store/cache/detachedCachedEvent';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedThreadEvent,
} from '../../event-store/cache/eventRepository';
import { hydrateLoadedEvent } from '../../event-store/cache/useRoomEvent';
import { isThreadHistoryUnavailable } from '../../event-store/engine/threadRelationsFetcher';
import { findThreadRoom } from '../../event-store/threads/threadRouteUtils';
import { isVisibleThreadReplyEvent } from '../../event-store/threads/threadUtils';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { isRecord } from '../../lib/isRecord';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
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
  const lease = sessionId ? captureCacheStoreWriteLease(sessionId, room.roomId) : undefined;
  const leased = () => !lease || isCacheStoreWriteLeaseCurrent(lease);
  const canQueue = () => isCurrentThreadOpen() && canQueueTarget();
  const queue = (id: string) => {
    if (canQueue()) targets.queue({ threadId, eventId: id, highlight: true });
  };
  let releaseTarget: (() => void) | undefined;
  let unwatch: (() => void) | undefined;

  const canShowTarget = () =>
    canQueue() &&
    leased() &&
    !isForkDraft &&
    (findThreadRoom(mx.getRooms(), threadId)?.roomId ?? room.roomId) === room.roomId;
  const isLinkedTarget = (id: string) => {
    const thread = room.getThread(threadId);
    return !!thread && getThreadTimelineEvents(thread).some((event) => event.getId() === id);
  };
  const canShowDetached = (id: string) =>
    canShowTarget() && !room.findTimelineEventById(id) && !isLinkedTarget(id);

  const isVisibleTarget = (event: MatrixEvent) => {
    const sender = event.getSender();
    return (
      event.getId() === targetId &&
      event.getRoomId() === room.roomId &&
      event.getStateKey?.() === undefined &&
      event.threadRootId === threadId &&
      isVisibleThreadReplyEvent(event, room) &&
      (!sender || !mx.isUserIgnored(sender))
    );
  };
  // Context can be indexed on an SDK timeline disconnected from the rendered live chain.
  const findIndexedTarget = (id: string) => {
    const indexed = room.getThread(threadId)?.getUnfilteredTimelineSet().findEventById(id);
    if (
      indexed &&
      mx.getRoom(room.roomId) === room &&
      canShowTarget() &&
      !isLinkedTarget(id) &&
      !isKnownRedactedEventId(room, id) &&
      isVisibleTarget(indexed)
    )
      return indexed;
    return undefined;
  };
  const targetCurrent = (id: string, indexed?: MatrixEvent) => () =>
    indexed ? findIndexedTarget(id) === indexed : canShowDetached(id);
  const showReply = (id: string, target: MatrixEvent, permits: (event: MatrixEvent) => boolean) => {
    if (!leased() || !permits(target) || !isVisibleTarget(target)) return false;

    // Let sync redact this reply without putting it on a timeline or creating a thread.
    const { event: reply, release } = registerScopedKnownEvent(room, target);
    if (!permits(reply) || !isVisibleTarget(reply)) {
      release?.();
      return false;
    }
    releaseTarget = release ?? releaseTarget;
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

  const showSaved = async (id: string, indexed?: MatrixEvent) => {
    if (!sessionId || !lease) return false;
    const saved = await readDetachedCachedEvent(
      mx,
      room,
      lease,
      id,
      targetCurrent(id, indexed),
      () => loadCachedThreadEvent(sessionId, room.roomId, threadId, id),
      indexed
    );
    if (!saved) return false;
    if (!indexed) return showReply(id, saved.event, saved.permits);
    if (!saved.permits(indexed)) return false;
    showDetachedTarget(indexed);
    return true;
  };
  const showExact = async (id: string, indexed?: MatrixEvent) => {
    const current = targetCurrent(id, indexed);
    if (!current() || navigator.onLine === false) return false;
    const [error, raw] = await to(mx.fetchRoomEvent(room.roomId, id));
    if (!current()) return false;
    if (error instanceof ConnectionError) return !indexed && showSaved(id);
    if (
      error ||
      !raw ||
      raw.event_id !== id ||
      raw.room_id !== room.roomId ||
      raw.state_key !== undefined ||
      raw.unsigned?.redacted_because
    )
      return false;
    const relation: unknown = raw.content?.['m.relates_to'];
    if (
      !isRecord(relation) ||
      relation.rel_type !== RelationType.Thread ||
      relation.event_id !== threadId
    )
      return false;
    if (indexed) {
      const permits = await resolveIndexedServerRevision(mx, room, lease, indexed, raw, current);
      if (!permits?.()) return false;
      showDetachedTarget(indexed);
      return true;
    }
    const [hydrateError, target] = await to(hydrateLoadedEvent(mx, raw));
    return !hydrateError && showReply(id, target, current);
  };
  // SDK thread context also requests the root and its relations. A denial there
  // is not a denial of the explicit reply itself.
  const isRootHistoryError = (error: unknown) =>
    error instanceof MatrixError &&
    isThreadHistoryUnavailable(error) &&
    ['event', 'relations'].some((endpoint) =>
      error.url
        ?.split('?')[0]
        ?.endsWith(
          `/rooms/${encodeURIComponent(room.roomId)}/${endpoint}/${encodeURIComponent(threadId)}`
        )
    );
  const loadOnline = async (id: string) => {
    const thread = room.getThread(threadId);
    const timelineSet = thread?.getUnfilteredTimelineSet();
    if (thread && timelineSet) {
      // The SDK returns an indexed timeline without requesting fresh context.
      const retained = !!timelineSet.findEventById(id);
      const [error] = await to(mx.getEventTimeline(timelineSet, id));
      if (!isCurrentThreadOpen()) return false;
      if (!error) notifyEventsChanged();
      if (readRows().some(isVisibleTarget)) return true;
      if (
        !error &&
        room.getThread(threadId) === thread &&
        thread.getUnfilteredTimelineSet() === timelineSet
      ) {
        const indexed = findIndexedTarget(id);
        if (indexed) {
          if (retained)
            return (
              (await showSaved(id, indexed)) ||
              (await showExact(id, indexed)) ||
              readRows().some(isVisibleTarget)
            );
          showDetachedTarget(indexed);
          return true;
        }
      }
      if (error && !(error instanceof ConnectionError) && !isRootHistoryError(error)) return false;
    } else if (readRows().some(isVisibleTarget)) return true;
    return (await showExact(id)) || readRows().some(isVisibleTarget);
  };
  let online: Promise<boolean> | undefined;
  const load = async () => {
    if (!targetId || !isCurrentThreadOpen() || navigator.onLine === false) return false;
    const shown = await (online ??= loadOnline(targetId));
    if (shown) queue(targetId);
    return shown;
  };

  return {
    loadCached: async () => {
      if (!targetId || !canQueue()) return;
      if (readRows().some(isVisibleTarget)) return queue(targetId);
      if (navigator.onLine === false && (await showSaved(targetId, findIndexedTarget(targetId))))
        queue(targetId);
    },
    onHistoryUnavailable: async (reportMissing: boolean) => {
      const shown = await load();
      if (!shown && reportMissing && isCurrentThreadOpen()) onThreadLoadError?.(threadId);
    },
    load,
    cleanup: () => {
      unwatch?.();
      releaseTarget?.();
    },
  };
};
