import { useEffect, useState } from 'react';
import {
  ClientEvent,
  Direction,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { compareThreadRenderOrder } from '../event-store/threads/threadRenderUtils';
import {
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
  silentRunTargets,
} from '../matrix/protocol/silentScheduleRun';
import { planSilentRunFolds, projectRoomRows, viewMembershipFolds } from './membershipFolds';

const EMPTY: MatrixEvent[] = [];

/** Reference history is separate from thread replies; fetch it on open, then follow Matrix sync. */
export function useThreadSilentRuns(room: Room, threadId: string | undefined): MatrixEvent[] {
  const [snapshot, setSnapshot] = useState<{
    room: Room;
    threadId: string;
    events: MatrixEvent[];
  }>();
  useEffect(() => {
    if (!threadId || threadId.startsWith('~')) return undefined;
    const mx = room.client;
    if (typeof mx?.fetchRelations !== 'function') return undefined;
    const byId = new Map<string, MatrixEvent>();
    const deleted = new Set<string>();
    let active = true;
    const remember = (event: MatrixEvent) => {
      const id = event.getId();
      if (
        !id ||
        deleted.has(id) ||
        event.isRedacted() ||
        byId.get(id) === event ||
        event.getType() !== SILENT_SCHEDULE_RUN_EVENT_TYPE ||
        !silentRunTargets(event).includes(threadId)
      )
        return false;
      byId.set(id, event);
      return true;
    };
    const publish = () => setSnapshot({ room, threadId, events: [...byId.values()] });
    const onEvent = (event: MatrixEvent) => {
      if (event.getRoomId() === room.roomId && remember(event)) publish();
    };
    const onRedaction = (event: MatrixEvent) => {
      const id: unknown = event.event.redacts ?? event.getContent().redacts;
      if (typeof id !== 'string') return;
      deleted.add(id);
      if (byId.delete(id)) publish();
    };
    room.on(RoomEvent.Timeline, onEvent);
    room.on(RoomEvent.Redaction, onRedaction);
    mx.on(ClientEvent.Event, onEvent);
    mx.on(MatrixEventEvent.Decrypted, onEvent);
    room.getLiveTimeline().getEvents().forEach(remember);
    if (byId.size) publish();
    else setSnapshot(undefined);

    const load = async () => {
      const map = mx.getEventMapper({ decrypt: false });
      let from: string | undefined;
      const seenTokens = new Set<string>();
      do {
        // Await each Matrix continuation token, not a timer; keep live events on fetch failure.
        // eslint-disable-next-line no-await-in-loop
        const page = await mx.fetchRelations(room.roomId, threadId, RelationType.Reference, null, {
          dir: Direction.Backward,
          ...(from ? { from } : {}),
        });
        if (!active) return;
        const events = page.chunk.map((event) => map({ ...event, room_id: room.roomId }));
        // eslint-disable-next-line no-await-in-loop
        await Promise.allSettled(events.map((event) => mx.decryptEventIfNeeded(event)));
        if (!active) return;
        events.forEach(remember);
        if (byId.size) publish();
        from = page.next_batch ?? undefined;
        if (!from || seenTokens.has(from)) return;
        seenTokens.add(from);
      } while (active);
    };
    void load().catch(() => undefined);
    return () => {
      active = false;
      room.off(RoomEvent.Timeline, onEvent);
      room.off(RoomEvent.Redaction, onRedaction);
      mx.off(ClientEvent.Event, onEvent);
      mx.off(MatrixEventEvent.Decrypted, onEvent);
    };
  }, [room, threadId]);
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
