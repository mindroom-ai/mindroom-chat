import { useEffect, useState } from 'react';
import {
  ClientEvent,
  EventType,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  SyncState,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { fetchThreadRelationPage } from '../event-store/engine/threadRelationsFetcher';
import { compareThreadRenderOrder } from '../event-store/threads/threadRenderUtils';
import { matchesEnum } from '../lib/matchesEnum';
import {
  isSilentScheduledContent,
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
    const controller = new AbortController();
    const { signal } = controller;
    const byId = new Map<string, MatrixEvent>();
    const deleted = new Set<string>();
    const requested = new WeakSet<MatrixEvent>();
    const remember = (event: MatrixEvent) => {
      const id = event.getId();
      if (
        !id ||
        deleted.has(id) ||
        event.isRedacted() ||
        byId.has(id) ||
        event.getType() !== SILENT_SCHEDULE_RUN_EVENT_TYPE ||
        !silentRunTargets(event).includes(threadId)
      )
        return false;
      byId.set(id, event);
      return true;
    };
    const publish = () => setSnapshot({ room, threadId, events: [...byId.values()] });
    const onEvent = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId) return;
      // Detached history has no SDK timeline to emit RoomEvent.Redaction for its target.
      if (matchesEnum(event.getWireType(), EventType.RoomRedaction)) {
        const id: unknown = event.event.redacts ?? event.getWireContent().redacts;
        if (event.status || typeof id !== 'string') return;
        deleted.add(id);
        if (byId.delete(id)) publish();
      } else if (remember(event)) publish();
      else if (
        event.isEncrypted() &&
        !event.getClearContent() &&
        !event.isRedacted() &&
        !deleted.has(event.getId() ?? '') &&
        !requested.has(event) &&
        silentRunWireReference(event) === threadId
      ) {
        requested.add(event);
        void mx.decryptEventIfNeeded(event).catch(() => undefined);
      }
    };

    const map = mx.getEventMapper({ decrypt: false });
    const seenTokens = new Set<string>();
    let from: string | undefined;
    let failed = false;
    let reconnects = 0;
    const load = async () => {
      do {
        // eslint-disable-next-line no-await-in-loop
        const page = await fetchThreadRelationPage(
          mx,
          room.roomId,
          threadId,
          RelationType.Reference,
          { from, signal }
        );
        if (signal.aborted) return;
        const events = page.chunk
          .filter(
            ({ event_id: id, type, content }) =>
              !deleted.has(id) &&
              !byId.has(id) &&
              (type === SILENT_SCHEDULE_RUN_EVENT_TYPE || isSilentScheduledContent(content))
          )
          .map((event) => map({ ...event, room_id: room.roomId }));
        // eslint-disable-next-line no-await-in-loop
        await Promise.allSettled(events.map((event) => mx.decryptEventIfNeeded(event)));
        if (signal.aborted) return;
        if (events.filter(remember).length > 0) publish();
        from = page.next_batch ?? undefined;
        if (!from || seenTokens.has(from)) return;
        seenTokens.add(from);
      } while (!signal.aborted);
    };
    const start = () => {
      failed = false;
      const attempt = reconnects;
      void load().catch(() => {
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
    room.on(RoomEvent.Timeline, onEvent);
    room.on(RoomEvent.Redaction, onEvent);
    mx.on(ClientEvent.Event, onEvent);
    mx.on(MatrixEventEvent.Decrypted, onEvent);
    mx.on(ClientEvent.Sync, onSync);
    room.getLiveTimeline().getEvents().forEach(onEvent);
    publish();
    start();
    return () => {
      controller.abort();
      room.off(RoomEvent.Timeline, onEvent);
      room.off(RoomEvent.Redaction, onEvent);
      mx.off(ClientEvent.Event, onEvent);
      mx.off(MatrixEventEvent.Decrypted, onEvent);
      mx.off(ClientEvent.Sync, onSync);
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
  const rootAt = rows.findIndex((event) => event.getId() === rootId);
  const auditEvents = runs.filter(
    (event) =>
      !ignored.has(event.getSender() ?? '') &&
      (!forkEnd || compareThreadRenderOrder(event, forkEnd) < 0)
  );
  const ids = new Set(auditEvents.map((event) => event.getId()));
  const prefix = rows.slice(0, rootAt + 1);
  const events = [
    ...prefix,
    ...rows
      .slice(rootAt + 1)
      .filter((event) => !ids.has(event.getId()))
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
