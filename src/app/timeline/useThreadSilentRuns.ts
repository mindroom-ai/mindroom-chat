import { useEffect, useState } from 'react';
import {
  ClientEvent,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  SyncState,
  type EventTimeline,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { fetchThreadRelationPage } from '../event-store/engine/threadRelationsFetcher';
import {
  isUnreadableSilentRunCandidate,
  registerThreadSilentRunsLoader,
} from '../event-store/threads/loadedThreadSilentRuns';
import { compareThreadRenderOrder } from '../event-store/threads/threadRenderUtils';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { matchesEnum } from '../lib/matchesEnum';
import { prioritizeDecryption } from '../matrix/client/decryptionQueue';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { readTriggerWake, type TriggerWakeInfo } from '../matrix/protocol/triggerWake';
import {
  isSilentScheduledEvent,
  isSilentRunAuditCandidate,
  readSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
  silentRunTargets,
  silentRunWireReference,
} from '../matrix/protocol/silentScheduleRun';
import { SCREEN_REPLIES } from '../threads/open/threadOpenFirstPaint';
import { planSilentRunFolds, projectRoomRows, viewMembershipFolds } from './membershipFolds';

const EMPTY: MatrixEvent[] = [];
const RUNS_PER_PAGE = 100;
// Count only detached targets installed by this hook, not other users of the room lookup.
const knownTargetUsersByRoom = new WeakMap<Room, WeakMap<MatrixEvent, number>>();

/** Forget the detached targets that no open or closed thread uses anymore. */
const releaseOwned = (
  room: Room,
  owned: Map<MatrixEvent, string>,
  keep: (event: MatrixEvent) => boolean = () => false
) => {
  const knownTargetUsers = knownTargetUsersByRoom.get(room)!;
  for (const [event, id] of owned) {
    if (keep(event)) continue;
    owned.delete(event);
    const users = knownTargetUsers.get(event)! - 1;
    if (users > 0) knownTargetUsers.set(event, users);
    else {
      knownTargetUsers.delete(event);
      if (room.getKnownEvent(id) === event) room.forgetKnownEvent(id);
    }
  }
};

/**
 * The newest runs a closed thread showed, so that it reopens folded. Their detached targets stay
 * known so that redactions still reach them.
 */
type ClosedThreadRuns = {
  events: MatrixEvent[];
  owned: Map<MatrixEvent, string>;
  timeline: EventTimeline;
};
const closedRunsByRoom = new WeakMap<Room, Map<string, ClosedThreadRuns>>();

/**
 * Leaves out what a redaction may have missed: everything after a gap in the room's history, and
 * runs the room forgot, such as with its offline content.
 */
const readClosedRuns = (room: Room, threadId: string | undefined): MatrixEvent[] => {
  const closed = threadId && closedRunsByRoom.get(room)?.get(threadId);
  if (!closed || closed.timeline !== room.getLiveTimeline()) return EMPTY;
  return closed.events.filter((event) => {
    const id = event.getId()!;
    const isKnown = [room.findTimelineEventById(id), room.getKnownEvent(id)].includes(event);
    return isKnown && !event.isRedacted();
  });
};

/** Reference history is separate from thread replies; fetch it on open, then follow Matrix sync. */
export function useThreadSilentRuns(room: Room, threadId: string | undefined): MatrixEvent[] {
  const mx = room.client;
  const [snapshot, setSnapshot] = useState<{
    room: Room;
    threadId: string;
    events: MatrixEvent[];
  }>();
  useEffect(() => {
    if (!threadId || threadId.startsWith('~') || !mx?.fetchRelations) return undefined;
    const loader = registerThreadSilentRunsLoader(room, threadId);
    let controller = new AbortController();
    const byId = new Map<string, MatrixEvent>();
    const closedRuns = closedRunsByRoom.get(room) ?? new Map<string, ClosedThreadRuns>();
    closedRunsByRoom.set(room, closedRuns);
    const last = closedRuns.get(threadId);
    const lastRuns = readClosedRuns(room, threadId);
    closedRuns.delete(threadId);
    const owned = last?.owned ?? new Map<MatrixEvent, string>();
    const visible = new Map<string, MatrixEvent>();
    const detached = new Map<string, MatrixEvent>();
    const knownTargetUsers = knownTargetUsersByRoom.get(room) ?? new WeakMap<MatrixEvent, number>();
    knownTargetUsersByRoom.set(room, knownTargetUsers);
    const pendingRedactions = new Map<string, Set<MatrixEvent>>();
    const deleted = new Set<string>();
    const watched = new Set<MatrixEvent>();
    // The room timeline that the rows on screen belong to, behind the live one until a gap is reloaded.
    let timeline = room.getLiveTimeline();
    let historyComplete = false;
    let exhausted = false;
    let failed = false;
    let trackedLive = new WeakSet<MatrixEvent>();
    let decryptingPage: MatrixEvent[] | undefined;
    const publishStore = () => {
      const complete =
        exhausted &&
        !failed &&
        ![...detached].some(
          ([id, event]) =>
            !deleted.has(id) && !event.isRedacted() && isUnreadableSilentRunCandidate(event)
        );
      const events = [...byId.values()];
      visible.forEach((event, id) => {
        if (!byId.has(id)) events.push(event);
      });
      loader.update(events, complete);
    };
    const publishRows = () => setSnapshot({ room, threadId, events: [...visible.values()] });
    const publish = () => {
      publishRows();
      publishStore();
    };
    const forgetRedacted = (target: MatrixEvent, id: string) => {
      if (!target.isRedacted()) return;
      deleted.add(id);
      byId.delete(id);
      if (visible.delete(id)) publish();
      else if (detached.has(id)) publishStore();
    };
    const onBeforeRedaction = (target: MatrixEvent) => {
      const id = target.getId();
      const { signal } = controller;
      // Detached events do not relay this to Room. Wait for the SDK to strip the target.
      queueMicrotask(() => {
        if (!signal.aborted && id) forgetRedacted(target, id);
      });
    };
    const watch = (event: MatrixEvent) => {
      if (watched.has(event)) return;
      watched.add(event);
      event.on(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
    };
    const register = (event: MatrixEvent, id: string): MatrixEvent => {
      const alreadyKnown = room.getKnownEvent(id);
      const target = room.addKnownEvent(event);
      if (!owned.has(target) && room.getKnownEvent(id) === target) {
        const users = knownTargetUsers.get(target) ?? 0;
        if (users > 0 || !alreadyKnown) {
          knownTargetUsers.set(target, users + 1);
          owned.set(target, id);
        }
      }
      watch(target);
      return target;
    };
    const releaseTargets = (keep: (event: MatrixEvent) => boolean) => {
      for (const target of watched) {
        if (keep(target)) continue;
        target.off(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
        watched.delete(target);
      }
      releaseOwned(room, owned, keep);
    };
    const adjudicate = (target: MatrixEvent, id: string, redaction: MatrixEvent) => {
      if (!target.isRedacted()) {
        // Room versions 11+ can carry the target only in content; the SDK applies the legacy field.
        const normalized = redaction.event.redacts
          ? redaction
          : new MatrixEvent({ ...redaction.event, redacts: id });
        // A nonempty batch asks the patched SDK to check authority. Do not emit a new sync event.
        room.tryApplyRedaction(normalized, [normalized], false);
      }
      forgetRedacted(target, id);
    };
    const onRedaction = (redaction: MatrixEvent) => {
      const id: unknown = redaction.event.redacts ?? redaction.getWireContent().redacts;
      if (redaction.status || !redaction.getSender() || typeof id !== 'string' || deleted.has(id))
        return;
      const target = byId.get(id) ?? detached.get(id) ?? visible.get(id);
      if (target) return adjudicate(register(target, id), id, redaction);
      if (historyComplete) return;
      // The target might still be in flight via /relations. An unauthorised redaction is not a tombstone.
      const candidates = pendingRedactions.get(id) ?? new Set();
      candidates.add(redaction);
      pendingRedactions.set(id, candidates);
    };
    const catchUpRedactions = (event: MatrixEvent, id: string) => {
      const candidates = pendingRedactions.get(id);
      if (candidates) {
        pendingRedactions.delete(id);
        for (const redaction of candidates) adjudicate(event, id, redaction);
      }
      return event;
    };
    const track = (event: MatrixEvent, id: string) => {
      const target = register(event, id);
      detached.set(id, target);
      return catchUpRedactions(target, id);
    };
    const remember = (event: MatrixEvent) => {
      const run = readSilentRun(event);
      if (
        !run ||
        deleted.has(run.id) ||
        byId.has(run.id) ||
        !silentRunTargets(event).includes(threadId)
      )
        return;
      const target = pendingRedactions.has(run.id)
        ? catchUpRedactions(register(event, run.id), run.id)
        : event;
      if (target.isRedacted()) return;
      watch(target);
      byId.set(run.id, target);
    };
    const ingest = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId) return;
      if (matchesEnum(event.getWireType(), EventType.RoomRedaction)) return onRedaction(event);
      remember(event);
      const id = event.getId();
      if (
        id &&
        isUnreadableSilentRunCandidate(event) &&
        !event.isRedacted() &&
        !deleted.has(id) &&
        !trackedLive.has(event) &&
        silentRunWireReference(event) === threadId
      ) {
        trackedLive.add(event);
        const target = track(event, id);
        if (exhausted) publishStore();
        if (!target.isRedacted() && !target.getClearContent())
          void mx.decryptEventIfNeeded(target).catch(() => undefined);
      }
    };
    const publishLive = (event: MatrixEvent) => {
      const id = event.getId();
      const audit = id && byId.get(id);
      if (id && audit && visible.get(id) !== audit) {
        visible.set(id, audit);
        publish();
      }
    };
    const onEvent = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId) return;
      ingest(event);
      publishLive(event);
    };
    const onDecrypted = (event: MatrixEvent) => {
      const id = event.getId();
      if (!id || event.getRoomId() !== room.roomId) return;
      const isDetached = detached.get(id) === event;
      const isRun = event.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE;
      if (!isRun && !isDetached) {
        // Relation history can load the run before its visible wake gets a room key.
        if (
          matchesEnum(event.getType(), EventType.RoomMessage) &&
          readCachedWake(event.getContent<Record<string, unknown>>()) &&
          [...visible.values()].some((audit) => readSilentRun(audit)?.triggerEventId === id)
        )
          publishRows();
        return;
      }
      const isLive = trackedLive.has(event) || room.findTimelineEventById(id) === event;
      // This page will publish as a batch. Live events and earlier-page keys still publish now.
      if (isDetached && !isLive && decryptingPage?.includes(event)) return;
      if (isRun) {
        if (isLive) onEvent(event);
        else if (isDetached) {
          remember(event);
          if (historyComplete || failed) publishLive(event);
        }
      }
      if (isDetached) publishStore();
    };

    const map = mx.getEventMapper({ decrypt: false });
    const seenTokens = new Set<string>();
    let from: string | undefined;
    let reconnects = 0;
    // Only exhausted history can replace the snapshot. Partial history adds verified runs
    // without dropping earlier rows or their redaction listeners.
    const publishHistory = (replace = false) => {
      if (!replace && !byId.size) return publishStore();
      if (replace) {
        timeline = room.getLiveTimeline();
        visible.clear();
        releaseTargets((event) => {
          const id = event.getId();
          return !!id && (byId.get(id) === event || detached.get(id) === event);
        });
      }
      for (const [id, event] of byId) visible.set(id, event);
      publish();
    };
    const load = async (signal: AbortSignal) => {
      do {
        // eslint-disable-next-line no-await-in-loop
        const page = await fetchThreadRelationPage(
          mx,
          room.roomId,
          threadId,
          RelationType.Reference,
          { from, signal, limit: RUNS_PER_PAGE }
        );
        if (signal.aborted) return;
        const events = page.chunk
          .filter(
            (raw) =>
              !deleted.has(raw.event_id) &&
              !byId.has(raw.event_id) &&
              isSilentRunAuditCandidate(raw)
          )
          .map((raw) => track(map({ ...raw, room_id: room.roomId }), raw.event_id))
          .filter((event) => !event.isRedacted());
        decryptingPage = events;
        // The newest rows on screen fold into these runs, so they don't wait for older ones.
        const newest = from ? EMPTY : events.slice(0, SCREEN_REPLIES);
        newest.forEach(prioritizeDecryption);
        try {
          const decrypting = events.map((event) => mx.decryptEventIfNeeded(event));
          if (newest.length) {
            // eslint-disable-next-line no-await-in-loop
            await Promise.allSettled(decrypting.slice(0, newest.length));
            if (signal.aborted) return;
            newest.forEach(remember);
            for (const [id, event] of byId) visible.set(id, event);
            publishRows();
          }
          // eslint-disable-next-line no-await-in-loop
          await Promise.allSettled(decrypting);
        } finally {
          if (decryptingPage === events) decryptingPage = undefined;
        }
        if (signal.aborted) return;
        events.forEach(remember);
        from = page.next_batch ?? undefined;
        if (!from || seenTokens.has(from)) {
          // A repeated cursor ends paging without proving that reference history was exhausted.
          historyComplete = true;
          exhausted = !from && !failed;
          pendingRedactions.clear();
          publishHistory(!from);
          return;
        }
        publishStore();
        seenTokens.add(from);
      } while (!signal.aborted);
    };
    const start = () => {
      failed = false;
      exhausted = false;
      publishStore();
      const attempt = reconnects;
      const { signal } = controller;
      void load(signal).catch(() => {
        if (signal.aborted) return;
        failed = true;
        publishHistory();
        // A reconnect can also arrive while the old request is still rejecting.
        if (attempt !== reconnects) start();
      });
    };
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (state !== SyncState.Syncing || previous === SyncState.Syncing) return;
      reconnects += 1;
      if (failed) start();
    };
    const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
      if (timelineSet !== room.getUnfilteredTimelineSet()) return;
      exhausted = false;
      controller.abort();
      controller = new AbortController();
      for (const [id, event] of visible) forgetRedacted(event, id);
      releaseTargets((event) => visible.get(event.getId() ?? '') === event);
      byId.clear();
      detached.clear();
      decryptingPage = undefined;
      pendingRedactions.clear();
      historyComplete = false;
      trackedLive = new WeakSet();
      seenTokens.clear();
      from = undefined;
      room.getLiveTimeline().getEvents().forEach(ingest);
      start();
    };
    room.on(RoomEvent.Timeline, onEvent);
    room.on(RoomEvent.Redaction, onEvent);
    room.on(RoomEvent.TimelineReset, onReset);
    mx.on(ClientEvent.Event, onEvent);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    mx.on(ClientEvent.Sync, onSync);
    lastRuns.forEach((event) => {
      watch(event);
      visible.set(event.getId()!, event);
    });
    if (last) publishRows();
    room.getLiveTimeline().getEvents().forEach(ingest);
    publishHistory();
    start();
    return () => {
      controller.abort();
      room.off(RoomEvent.Timeline, onEvent);
      room.off(RoomEvent.Redaction, onEvent);
      room.off(RoomEvent.TimelineReset, onReset);
      mx.off(ClientEvent.Event, onEvent);
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
      mx.off(ClientEvent.Sync, onSync);
      watched.forEach((target) => target.off(MatrixEventEvent.BeforeRedaction, onBeforeRedaction));
      const newest = [...visible.values()].sort((a, b) => b.getTs() - a.getTs());
      const kept = new Set(newest.slice(0, RUNS_PER_PAGE));
      releaseOwned(room, owned, (event) => kept.has(event));
      // Another view of this thread can have closed first.
      releaseOwned(room, closedRuns.get(threadId)?.owned ?? new Map());
      closedRuns.delete(threadId);
      if (kept.size) closedRuns.set(threadId, { events: [...kept], owned, timeline });
      loader.dispose();
    };
  }, [mx, room, threadId]);
  if (snapshot?.room === room && snapshot.threadId === threadId) return snapshot.events;
  return readClosedRuns(room, threadId);
}

const wakeCache = new WeakMap<Record<string, unknown>, TriggerWakeInfo | null>();
const readCachedWake = (content: Record<string, unknown>) => {
  if (!wakeCache.has(content)) wakeCache.set(content, readTriggerWake(content));
  return wakeCache.get(content);
};

/** Keep the fork prefix and root in place; merge the audits into the thread's own rows only. */
export const projectThreadSilentRuns = (
  rows: MatrixEvent[],
  runs: MatrixEvent[],
  rootId: string,
  forkEnd: MatrixEvent | undefined,
  ignored: ReadonlySet<string>,
  room: Room,
  showHiddenEvents = false,
  prefixLength = 0,
  keepIds?: ReadonlySet<string>
) => {
  const ownStart = Math.max(prefixLength, rows.findIndex((event) => event.getId() === rootId) + 1);
  const ownRows = rows.slice(ownStart).filter((event) => !isSilentScheduledEvent(event, room));
  const isSkipped = (event: MatrixEvent) =>
    ignored.has(event.getSender() ?? '') || (!showHiddenEvents && event.isRedacted());
  const ownById = new Map(ownRows.map((event) => [event.getId(), event]));
  const absorbed = new Map<string, { runId: string; info: TriggerWakeInfo; event: MatrixEvent }>();
  const trusted = (event: MatrixEvent) =>
    event.getRoomId() === room.roomId &&
    isTrustedMindroomAgent(event.getSender(), room.myUserId, room);
  const auditEvents = runs.filter((event) => {
    const run = readSilentRun(event);
    if (
      !run ||
      isSkipped(event) ||
      (forkEnd && compareThreadRenderOrder(event, forkEnd, rootId) >= 0)
    )
      return false;
    const trigger = ownById.get(run.triggerEventId);
    if (
      trigger &&
      trigger !== forkEnd &&
      !absorbed.has(run.triggerEventId) &&
      !keepIds?.has(run.triggerEventId) &&
      matchesEnum(trigger.getType(), EventType.RoomMessage) &&
      trigger.getStateKey() === undefined &&
      !isRowlessTimelineEvent(trigger) &&
      !isSkipped(trigger) &&
      trusted(event) &&
      trusted(trigger)
    ) {
      const info = readCachedWake(trigger.getContent<Record<string, unknown>>());
      if (info) absorbed.set(run.triggerEventId, { runId: run.id, info, event: trigger });
    }
    return true;
  });
  const events = [
    ...rows.slice(0, ownStart).filter((event) => !isSilentScheduledEvent(event, room)),
    ...ownRows
      .filter((event) => !absorbed.has(event.getId() ?? ''))
      .concat(auditEvents)
      .sort(compareThreadRenderOrder),
  ];
  const folds = planSilentRunFolds(events, isSkipped).map((fold) => ({
    ...fold,
    runs: fold.runs.map((run) => {
      const wake = absorbed.get(run.triggerEventId);
      return { ...run, wake: wake?.runId === run.id ? wake : undefined };
    }),
  }));
  const view = viewMembershipFolds([], () => false, folds);
  return { ...projectRoomRows(events, [], view), view };
};
