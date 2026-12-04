import { useEffect, useState } from 'react';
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
import { compareThreadRenderOrder } from '../event-store/threads/threadRenderUtils';
import { matchesEnum } from '../lib/matchesEnum';
import {
  isSilentScheduledContent,
  isSilentScheduledEvent,
  readSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
  silentRunTargets,
  silentRunWireReference,
} from '../matrix/protocol/silentScheduleRun';
import { planSilentRunFolds, projectRoomRows, viewMembershipFolds } from './membershipFolds';

const EMPTY: MatrixEvent[] = [];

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
    let controller = new AbortController();
    const byId = new Map<string, MatrixEvent>();
    const detached = new Map<string, MatrixEvent>();
    const owned = new Map<string, MatrixEvent>();
    const pendingRedactions = new Map<string, Set<MatrixEvent>>();
    const deleted = new Set<string>();
    const watched = new Set<MatrixEvent>();
    let historyComplete = false;
    let requested = new WeakSet<MatrixEvent>();
    const publish = () => setSnapshot({ room, threadId, events: [...byId.values()] });
    const forgetRedacted = (target: MatrixEvent, id: string) => {
      if (!target.isRedacted()) return false;
      deleted.add(id);
      return byId.delete(id);
    };
    const onBeforeRedaction = (target: MatrixEvent) => {
      const id = target.getId();
      const { signal } = controller;
      // Detached events do not relay this to Room. Wait for the SDK to strip the target.
      queueMicrotask(() => {
        if (!signal.aborted && id && forgetRedacted(target, id)) publish();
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
      if (!alreadyKnown && room.getKnownEvent(id) === target) owned.set(id, target);
      watch(target);
      return target;
    };
    const releaseTargets = () => {
      for (const target of watched) target.off(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
      watched.clear();
      for (const [id, event] of owned) {
        if (room.getKnownEvent(id) === event) room.forgetKnownEvent(id);
      }
      owned.clear();
      detached.clear();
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
      return forgetRedacted(target, id);
    };
    const onRedaction = (redaction: MatrixEvent) => {
      const id: unknown = redaction.event.redacts ?? redaction.getWireContent().redacts;
      if (redaction.status || !redaction.getSender() || typeof id !== 'string' || deleted.has(id))
        return false;
      const target = byId.get(id) ?? detached.get(id);
      if (target) return adjudicate(register(target, id), id, redaction);
      if (historyComplete) return false;
      // The target might still be in flight via /relations. An unauthorised redaction is not a tombstone.
      const candidates = pendingRedactions.get(id) ?? new Set();
      candidates.add(redaction);
      pendingRedactions.set(id, candidates);
      return false;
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
        return false;
      const target = pendingRedactions.has(run.id)
        ? catchUpRedactions(register(event, run.id), run.id)
        : event;
      if (target.isRedacted()) return false;
      watch(target);
      byId.set(run.id, target);
      return true;
    };
    const ingest = (event: MatrixEvent): boolean => {
      if (event.getRoomId() !== room.roomId) return false;
      if (matchesEnum(event.getWireType(), EventType.RoomRedaction)) return onRedaction(event);
      if (remember(event)) return true;
      const id = event.getId();
      if (
        id &&
        event.isEncrypted() &&
        !event.getClearContent() &&
        !event.isRedacted() &&
        !deleted.has(id) &&
        !requested.has(event) &&
        silentRunWireReference(event) === threadId
      ) {
        requested.add(event);
        const target = track(event, id);
        if (!target.isRedacted()) void mx.decryptEventIfNeeded(target).catch(() => undefined);
      }
      return false;
    };
    const onEvent = (event: MatrixEvent) => {
      if (ingest(event)) publish();
    };
    const onDecrypted = (event: MatrixEvent) => {
      const id = event.getId();
      if (
        event.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE &&
        event.getRoomId() === room.roomId &&
        id &&
        (detached.get(id) === event ||
          requested.has(event) ||
          room.findTimelineEventById(id) === event)
      )
        onEvent(event);
    };

    const map = mx.getEventMapper({ decrypt: false });
    const seenTokens = new Set<string>();
    let from: string | undefined;
    let failed = false;
    let reconnects = 0;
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
            ({ event_id: id, type, content }) =>
              !deleted.has(id) &&
              !byId.has(id) &&
              (type === SILENT_SCHEDULE_RUN_EVENT_TYPE || isSilentScheduledContent(content))
          )
          .map((raw) => track(map({ ...raw, room_id: room.roomId }), raw.event_id))
          .filter((event) => !event.isRedacted());
        // eslint-disable-next-line no-await-in-loop
        await Promise.allSettled(events.map((event) => mx.decryptEventIfNeeded(event)));
        if (signal.aborted) return;
        if (events.filter(remember).length > 0) publish();
        from = page.next_batch ?? undefined;
        if (!from || seenTokens.has(from)) {
          historyComplete = true;
          pendingRedactions.clear();
          return;
        }
        seenTokens.add(from);
      } while (!signal.aborted);
    };
    const start = () => {
      failed = false;
      const attempt = reconnects;
      const { signal } = controller;
      void load(signal).catch(() => {
        if (signal.aborted) return;
        failed = true;
        // A reconnect can also arrive while the old request is still rejecting.
        if (attempt !== reconnects) start();
      });
    };
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (state !== SyncState.Syncing || previous === SyncState.Syncing) return;
      reconnects += 1;
      if (failed) start();
    };
    const scan = () => {
      room.getLiveTimeline().getEvents().forEach(ingest);
      publish();
      start();
    };
    const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
      if (timelineSet !== room.getUnfilteredTimelineSet()) return;
      controller.abort();
      controller = new AbortController();
      releaseTargets();
      byId.clear();
      pendingRedactions.clear();
      historyComplete = false;
      requested = new WeakSet();
      seenTokens.clear();
      from = undefined;
      scan();
    };
    room.on(RoomEvent.Timeline, onEvent);
    room.on(RoomEvent.Redaction, onEvent);
    room.on(RoomEvent.TimelineReset, onReset);
    mx.on(ClientEvent.Event, onEvent);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    mx.on(ClientEvent.Sync, onSync);
    scan();
    return () => {
      controller.abort();
      room.off(RoomEvent.Timeline, onEvent);
      room.off(RoomEvent.Redaction, onEvent);
      room.off(RoomEvent.TimelineReset, onReset);
      mx.off(ClientEvent.Event, onEvent);
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
      mx.off(ClientEvent.Sync, onSync);
      releaseTargets();
    };
  }, [mx, room, threadId]);
  return snapshot?.room === room && snapshot.threadId === threadId ? snapshot.events : EMPTY;
}

/** Keep the fork prefix and root in place; merge the audits into the thread's own rows only. */
export const projectThreadSilentRuns = (
  rows: MatrixEvent[],
  runs: MatrixEvent[],
  rootId: string,
  forkEnd: MatrixEvent | undefined,
  ignored: ReadonlySet<string>
) => {
  const ordinary = rows.filter((event) => !isSilentScheduledEvent(event));
  const rootAt = ordinary.findIndex((event) => event.getId() === rootId);
  const auditEvents = runs.filter(
    (event) =>
      !ignored.has(event.getSender() ?? '') &&
      !!readSilentRun(event) &&
      (!forkEnd || compareThreadRenderOrder(event, forkEnd) < 0)
  );
  const events = [
    ...ordinary.slice(0, rootAt + 1),
    ...ordinary
      .slice(rootAt + 1)
      .concat(auditEvents)
      .sort(compareThreadRenderOrder),
  ];
  const view = viewMembershipFolds(
    [],
    () => false,
    planSilentRunFolds(events, () => false)
  );
  return { ...projectRoomRows(events, [], view), view };
};
