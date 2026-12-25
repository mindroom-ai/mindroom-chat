import {
  ConnectionError,
  EventStatus,
  MatrixError,
  RelationType,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import {
  type EditRevisionFloor,
  loadCanonicalDetachedEvent,
  readDetachedCachedEvent,
  resolveIndexedServerRevision,
} from '../../event-store/cache/detachedCachedEvent';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
} from '../../event-store/cache/eventRepository';
import { readExactRecallEvidence } from '../../event-store/cache/recallRepository';
import { hydrateLoadedEvent } from '../../event-store/cache/useRoomEvent';
import type { SyncEngine } from '../../event-store/engine';
import { isThreadHistoryUnavailable } from '../../event-store/engine/threadRelationsFetcher';
import { findThreadRoom } from '../../event-store/threads/threadRouteUtils';
import { isVisibleThreadReplyEvent } from '../../event-store/threads/threadUtils';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { isRecord } from '../../lib/isRecord';
import {
  collectExplicitRedactedEventIds,
  isKnownRedactedEventId,
} from '../../matrix/eventRevision';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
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
  subscribeRoomRecovery,
  targets,
  threadId,
}: {
  canQueueTarget?: (settled: boolean) => boolean;
  eventId?: string;
  isCurrentThreadOpen: () => boolean;
  isForkDraft?: boolean;
  mx: MatrixClient;
  notifyEventsChanged: () => void;
  onThreadLoadError?: (threadId: string) => void;
  readRows: () => MatrixEvent[];
  room: Room;
  sessionId?: string;
  showDetachedTarget: (event: MatrixEvent, withdraw?: boolean, clearFocus?: boolean) => void;
  subscribeRoomRecovery?: SyncEngine['subscribeRoomRecovery'];
  targets: ThreadTargetCommands;
  threadId: string;
}) => {
  const targetId = eventId === threadId ? undefined : eventId;
  const lease = sessionId ? captureCacheStoreWriteLease(sessionId, room.roomId) : undefined;
  const leased = () => !lease || isCacheStoreWriteLeaseCurrent(lease);
  const canQueue = (settled = false) => isCurrentThreadOpen() && canQueueTarget(settled);
  let settledJump = false;
  const queue = (id: string, settled = false) => {
    if (settledJump || !canQueue(settled)) return;
    settledJump = settled;
    const pending = targets.getPending();
    // Reuse a jump that has not tried the layout yet, not one that used the early window.
    if (pending?.eventId === id && !pending.attempts) return;
    targets.queue({ threadId, eventId: id, highlight: true });
  };
  let releaseTarget: (() => void) | undefined;
  let unwatch: (() => void) | undefined;
  let projection: { event: MatrixEvent; hidden?: boolean } | undefined;
  const showTarget = (event: MatrixEvent) => {
    projection = { event };
    showDetachedTarget(event);
  };
  const releaseProjection = () => {
    projection = undefined;
    unwatch?.();
    unwatch = undefined;
    releaseTarget?.();
    releaseTarget = undefined;
  };
  const withdrawTarget = (id: string, event: MatrixEvent, placed: boolean) => {
    const pending = targets.getPending();
    if (!placed && pending?.eventId === id) targets.discard(pending.requestId);
    showDetachedTarget(event, true, !placed);
  };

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
    const id = event.getId();
    const sender = event.getSender();
    return (
      !!id &&
      id === targetId &&
      event.getRoomId() === room.roomId &&
      event.getStateKey?.() === undefined &&
      event.threadRootId === threadId &&
      event.status !== EventStatus.CANCELLED &&
      !isKnownRedactedEventId(room, id) &&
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
    showTarget(reply);
    unwatch?.();
    unwatch = watchScopedKnownEvent(room, reply, (_, placed) => {
      if (!isCurrentThreadOpen() || projection?.event !== reply) return;
      withdrawTarget(id, reply, placed);
      releaseProjection();
    });
    return leased() && (room.getKnownEvent(id) === reply || !!room.findTimelineEventById(id));
  };

  const belongsToThread = (raw: Partial<IEvent>) => {
    const relation: unknown = raw.content?.['m.relates_to'];
    return (
      isRecord(relation) &&
      relation.rel_type === RelationType.Thread &&
      relation.event_id === threadId
    );
  };
  const readSaved = (id: string, current: () => boolean, retained?: MatrixEvent) =>
    lease &&
    readDetachedCachedEvent(
      mx,
      room,
      lease,
      id,
      current,
      async () => {
        const raw = await loadCanonicalDetachedEvent(lease, id);
        return raw && belongsToThread(raw) ? raw : undefined;
      },
      retained
    );
  const showSaved = async (id: string, indexed?: MatrixEvent) => {
    const saved = await readSaved(id, targetCurrent(id, indexed), indexed);
    if (!saved) return false;
    if ('floor' in saved) return saved.floor;
    if (!indexed) return showReply(id, saved.event, saved.permits);
    if (!saved.permits(indexed)) return false;
    showTarget(indexed);
    return true;
  };
  const showExact = async (id: string, indexed?: MatrixEvent, floor?: EditRevisionFloor) => {
    const current = targetCurrent(id, indexed);
    if (!current() || navigator.onLine === false) return false;
    if (indexed && lease) {
      // A retained context row may have been withdrawn while the thread was closed.
      const proof = await readExactRecallEvidence(lease.sessionId, room.roomId, [id]).catch(
        () => undefined
      );
      if (proof?.redacted.has(id) || !current()) return false;
    }
    const [error, raw] = await to(mx.fetchRoomEvent(room.roomId, id));
    if (!current()) return false;
    if (error instanceof ConnectionError) return !indexed && (await showSaved(id)) === true;
    if (
      error ||
      !raw ||
      raw.event_id !== id ||
      raw.room_id !== room.roomId ||
      raw.state_key !== undefined ||
      raw.unsigned?.redacted_because
    )
      return false;
    if (!belongsToThread(raw)) return false;
    if (indexed) {
      const permits = await resolveIndexedServerRevision(
        mx,
        room,
        lease,
        indexed,
        raw,
        current,
        floor
      );
      if (!permits?.()) return false;
      showTarget(indexed);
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
      if (!error && readRows().some(isVisibleTarget)) return true;
      if (
        !error &&
        room.getThread(threadId) === thread &&
        thread.getUnfilteredTimelineSet() === timelineSet
      ) {
        const indexed = findIndexedTarget(id);
        if (indexed) {
          if (retained) {
            const saved = await showSaved(id, indexed);
            if (saved === true) return true;
            return (
              (await showExact(id, indexed, saved || undefined)) ||
              (!saved && readRows().some(isVisibleTarget))
            );
          }
          showTarget(indexed);
          return true;
        }
      }
      if (error && !(error instanceof ConnectionError) && !isRootHistoryError(error)) return false;
    } else if (readRows().some(isVisibleTarget)) return false;
    return showExact(id);
  };
  let online: Promise<boolean> | undefined;
  const resolveOnline = () =>
    targetId && isCurrentThreadOpen() && navigator.onLine !== false
      ? (online ??= loadOnline(targetId))
      : false;
  const load = async (requireOnlineLookup = false) => {
    const shown = await resolveOnline();
    if (
      targetId &&
      (!requireOnlineLookup || shown) &&
      (readRows().some(isVisibleTarget) ||
        (projection && !projection.hidden && isVisibleTarget(projection.event)))
    )
      queue(targetId, true);
  };

  const recoverTarget = async (id: string, events: readonly MatrixEvent[]) => {
    const shown = projection;
    if (!shown || !isCurrentThreadOpen()) return;
    const { event } = shown;
    const removed = collectExplicitRedactedEventIds(events.map((row) => row.event));
    const editId = getAppliedEdit(event)?.getId();
    const originalRedacted = removed.has(id);
    // A later commit can remove the replacement while its authorization is being read.
    if (!originalRedacted && !(editId && removed.has(editId)) && !(shown.hidden && removed.size))
      return;
    const placed = () => isLinkedTarget(id) || readRows().some(isVisibleTarget);
    const linked = placed();
    withdrawTarget(id, event, linked);
    if (originalRedacted || linked) return releaseProjection();

    // Keep ownership of the SDK instance, but hide the stale text while checking saved evidence.
    const revision = { event, hidden: true };
    projection = revision;
    const current = () =>
      projection === revision &&
      isCurrentThreadOpen() &&
      !placed() &&
      (room.getKnownEvent(id) === event || room.findTimelineEventById(id) === event);
    const saved = await readSaved(id, current, event);
    if (projection !== revision || !isCurrentThreadOpen()) return;
    if (saved && !('floor' in saved) && saved.permits(event) && isVisibleTarget(event)) {
      showTarget(event);
      notifyEventsChanged();
    } else releaseProjection();
  };
  const unsubscribe =
    targetId &&
    subscribeRoomRecovery?.(room.roomId, (events) => {
      if (events) void recoverTarget(targetId, events);
    });

  return {
    loadCached: async () => {
      if (!targetId || settledJump || !canQueue()) return;
      if (readRows().some(isVisibleTarget)) return queue(targetId);
      if (
        navigator.onLine === false &&
        (await showSaved(targetId, findIndexedTarget(targetId))) === true
      )
        queue(targetId);
    },
    onHistoryUnavailable: async (reportMissing: boolean) => {
      const shown = await resolveOnline();
      if (!shown && reportMissing && isCurrentThreadOpen() && !readRows().some(isVisibleTarget))
        onThreadLoadError?.(threadId);
    },
    load,
    cleanup: () => {
      if (unsubscribe) unsubscribe();
      releaseProjection();
    },
  };
};
