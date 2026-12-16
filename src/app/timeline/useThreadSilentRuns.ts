import { useEffect, useMemo, useState } from 'react';
import {
  ClientEvent,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  SyncState,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { fetchThreadRelationPage } from '../event-store/engine/threadRelationsFetcher';
import {
  isUnreadableSilentRunCandidate,
  registerThreadSilentRunsLoader,
} from '../event-store/threads/loadedThreadSilentRuns';
import { compareThreadRenderOrder } from '../event-store/threads/threadRenderUtils';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { matchesEnum } from '../lib/matchesEnum';
import {
  isSilentScheduledEvent,
  isSilentRunAuditCandidate,
  readSilentRun,
  type RunningSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
  silentRunTargets,
  silentRunWireReference,
} from '../matrix/protocol/silentScheduleRun';
import { selectRunningSilentRuns, useSilentRunLeases } from './silentRunPresentation';
import {
  liveSilentRunFold,
  planSilentRunFolds,
  projectRoomRows,
  viewMembershipFolds,
} from './membershipFolds';

const EMPTY: MatrixEvent[] = [];
const EMPTY_LIVE: RunningSilentRun[] = [];
// Count only detached targets installed by this hook, not other users of the room lookup.
const knownTargetUsersByRoom = new WeakMap<Room, WeakMap<MatrixEvent, number>>();

/** Reference history is separate from thread replies; fetch it on open, then follow Matrix sync. */
export function useThreadSilentRuns(room: Room, threadId: string | undefined) {
  const mx = room.client;
  const { leases, fallbackPowerLevels } = useSilentRunLeases(
    typeof mx?.fetchRelations === 'function' ? room : undefined
  );
  const trustVersion = useAgentTrustVersion(room.roomId, mx);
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
    const visible = new Map<string, MatrixEvent>();
    const detached = new Map<string, MatrixEvent>();
    const knownTargetUsers = knownTargetUsersByRoom.get(room) ?? new WeakMap<MatrixEvent, number>();
    knownTargetUsersByRoom.set(room, knownTargetUsers);
    const owned = new Map<MatrixEvent, string>();
    const pendingRedactions = new Map<string, Set<MatrixEvent>>();
    const deleted = new Set<string>();
    const watched = new Set<MatrixEvent>();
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
      const events = [...byId.values()].filter((event) => !!readSilentRun(event));
      visible.forEach((event, id) => {
        if (!byId.has(id) && readSilentRun(event)) events.push(event);
      });
      loader.update(events, complete);
    };
    const publish = () => {
      setSnapshot({ room, threadId, events: [...visible.values()] });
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
    const releaseTargets = (keep: (event: MatrixEvent) => boolean = () => false) => {
      for (const target of watched) {
        if (keep(target)) continue;
        target.off(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
        watched.delete(target);
      }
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
      const id = event.getId();
      if (!id || deleted.has(id) || byId.has(id) || event.isRedacted()) return;
      // The SDK guard can hide running metadata until this sender becomes trusted.
      const candidate =
        event.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE &&
        silentRunWireReference(event) === threadId;
      if (!candidate && (!readSilentRun(event) || !silentRunTargets(event).includes(threadId)))
        return;
      const target = pendingRedactions.has(id) ? catchUpRedactions(register(event, id), id) : event;
      if (target.isRedacted()) return;
      watch(target);
      byId.set(id, target);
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
    const reveal = (event: MatrixEvent): boolean => {
      const id = event.getId();
      const stored = id && byId.get(id);
      if (!id || !stored || visible.get(id) === stored) return false;
      visible.set(id, stored);
      return true;
    };
    const publishLive = (event: MatrixEvent) => {
      if (reveal(event)) publish();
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
      if (!isRun && !isDetached) return;
      const isLive = trackedLive.has(event) || room.findTimelineEventById(id) === event;
      // This page will publish as a batch. Live events and earlier-page keys still publish now.
      if (isDetached && !isLive && decryptingPage?.includes(event)) return;
      if (isRun) {
        if (isLive) onEvent(event);
        else if (isDetached) {
          remember(event);
          if (historyComplete || failed || !readSilentRun(event)) publishLive(event);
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
          { from, signal, limit: 100 }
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
        try {
          // eslint-disable-next-line no-await-in-loop
          await Promise.allSettled(events.map((event) => mx.decryptEventIfNeeded(event)));
        } finally {
          if (decryptingPage === events) decryptingPage = undefined;
        }
        if (signal.aborted) return;
        let newCandidates = false;
        for (const event of events) {
          remember(event);
          if (!readSilentRun(event) && reveal(event)) newCandidates = true;
        }
        from = page.next_batch ?? undefined;
        if (!from || seenTokens.has(from)) {
          // A repeated cursor ends paging without proving that reference history was exhausted.
          historyComplete = true;
          exhausted = !from && !failed;
          pendingRedactions.clear();
          publishHistory(!from);
          return;
        }
        // The active target is useful now, even if pages of historical audits follow.
        if (newCandidates) publish();
        else publishStore();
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
      // A gap may have contained retirement of a live parent. Keep confirmed audits, but make
      // provisional candidates re-enter from the current timeline or refreshed references.
      let discardedLive = false;
      for (const [id, event] of visible) {
        forgetRedacted(event, id);
        if (!readSilentRun(event) && visible.delete(id)) discardedLive = true;
      }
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
      if (byId.size) publishHistory();
      else if (discardedLive) publish();
      start();
    };
    room.on(RoomEvent.Timeline, onEvent);
    room.on(RoomEvent.Redaction, onEvent);
    room.on(RoomEvent.TimelineReset, onReset);
    mx.on(ClientEvent.Event, onEvent);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    mx.on(ClientEvent.Sync, onSync);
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
      releaseTargets();
      loader.dispose();
    };
  }, [mx, room, threadId]);
  // Retain candidates independently of trust and Working; either can arrive after the parent.
  const events =
    snapshot?.room === room && snapshot.threadId === threadId ? snapshot.events : EMPTY;
  return useMemo(() => {
    void trustVersion;
    return {
      audits: events.filter((event) => !!readSilentRun(event)),
      live:
        threadId && events.length
          ? selectRunningSilentRuns(room, events, leases, threadId, fallbackPowerLevels)
          : EMPTY_LIVE,
    };
  }, [events, fallbackPowerLevels, leases, room, threadId, trustVersion]);
}

/** Keep the fork prefix and root in place; merge the audits into the thread's own rows only. */
export const projectThreadSilentRuns = (
  rows: MatrixEvent[],
  runs: MatrixEvent[],
  rootId: string,
  forkEnd: MatrixEvent | undefined,
  ignored: ReadonlySet<string>,
  room: Room,
  liveRuns: readonly RunningSilentRun[] = EMPTY_LIVE
) => {
  const ordinary = rows.filter((event) => !isSilentScheduledEvent(event, room));
  const rootAt = ordinary.findIndex((event) => event.getId() === rootId);
  const inScope = (event: MatrixEvent) =>
    !ignored.has(event.getSender() ?? '') &&
    (!forkEnd || compareThreadRenderOrder(event, forkEnd, rootId) < 0);
  const live = liveRuns
    .filter((run) => run.threadId === rootId && inScope(run.event))
    .map((run) => liveSilentRunFold(run, room));
  const events = [
    ...ordinary.slice(0, rootAt + 1),
    ...ordinary
      .slice(rootAt + 1)
      .concat(
        runs.filter((event) => !!readSilentRun(event) && inScope(event)),
        live.map(({ live: run }) => run.event)
      )
      .sort(compareThreadRenderOrder),
  ];
  const view = viewMembershipFolds([], () => false, [
    ...planSilentRunFolds(events, () => false, new Set(live.map(({ key }) => key))),
    ...live,
  ]);
  return { ...projectRoomRows(events, [], view), view };
};
