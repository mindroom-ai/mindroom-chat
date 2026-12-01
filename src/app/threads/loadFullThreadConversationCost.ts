import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { summarizeThreadConversationCost } from '../event-store/threads/threadConversationCost';
import {
  isThreadHistoryEvent,
  ownThreadId,
  resolveHopRoom,
} from '../event-store/threads/threadFork';
import { compareThreadRenderOrder } from '../event-store/threads/threadRenderUtils';
import type { CostRead } from '../event-store/threads/useThreadConversationCost';
import { getAppliedEdit } from '../matrix/protocol/untrustedContent';
import { getSerializedReplacementEventId } from '../matrix/editEvent';
import { isUnreadableYet } from '../matrix/decryptionWaits';
import { collectMessageEdits } from '../matrix/room';
import { getSyncedEdit } from '../matrix/client/syncedEdits';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import {
  loadForkHopHistory,
  readThreadHistory,
  type ThreadHistorySources,
} from '../event-store/threads/readThreadHistory';
import { loadThreadForkPrefix } from './fork/loadThreadForkPrefix';

type HistoryArgs = Omit<ThreadHistorySources, 'drainToStart'> & {
  threadId: string;
  liveEvents?: readonly MatrixEvent[];
  onRoom?: (roomId: string) => void;
};
type Viewer = { viewerId?: string; ignoredUserIds: ReadonlySet<string> };

export const readThreadConversationHistory = async ({
  threadId,
  liveEvents,
  onRoom,
  ...sources
}: HistoryArgs) => {
  const { room, isCurrent } = sources;
  const exact = { ...sources, drainToStart: true };
  const own = await readThreadHistory(exact, threadId, { liveEvents });
  const root = own.events.find((event) => event.getId() === threadId);
  const prefix =
    root && isCurrent()
      ? await loadThreadForkPrefix(
          {
            roomId: room.roomId,
            loadThreadEvents: (roomId, id, forkPointId) => {
              onRoom?.(roomId);
              return loadForkHopHistory(exact, roomId, id, forkPointId);
            },
          },
          root
        )
      : undefined;
  return { own, prefix };
};

type ConversationHistory = Awaited<ReturnType<typeof readThreadConversationHistory>>;
type CostArgs = Pick<HistoryArgs, 'mx' | 'room' | 'threadId'> & Viewer;

export const summarizeConversationHistory = (
  { mx, room, threadId, viewerId, ignoredUserIds }: CostArgs,
  { own, prefix }: ConversationHistory,
  observed: readonly MatrixEvent[] = []
) => {
  const byId = new Map(own.events.map((event) => [event.getId(), event]));
  const prefixRows = (prefix?.events ?? []).filter((event) =>
    resolveHopRoom(mx, room, event.getRoomId() ?? room.roomId)
  );
  const parents = new Map(prefixRows.map((event) => [event.getId(), event]));
  const applied = new Map(
    [...prefixRows, ...own.events].map((row) => [row.getId(), getAppliedEdit(row)])
  );
  const known = (id: string | undefined) => parents.get(id) ?? byId.get(id);
  const edits = new Map<string, MatrixEvent[]>();
  const addEdit = (edit: MatrixEvent) => {
    const relation = edit.getRelation();
    const id = relation?.event_id;
    if (
      !id ||
      relation.rel_type !== RelationType.Replace ||
      known(id)?.getRoomId() !== edit.getRoomId()
    )
      return;
    const siblings = edits.get(id) ?? [];
    siblings.push(edit);
    edits.set(id, siblings);
  };
  const newReplies = new Set<string>();
  for (const event of observed) {
    const id = event.getId();
    if (!id || event.isRedaction() || !resolveHopRoom(mx, room, event.getRoomId() ?? room.roomId))
      continue;
    const previous = known(id);
    if (previous && previous.getRoomId() === event.getRoomId()) {
      // A live decryption can supply plaintext for a detached copy, not resurrect a redacted one.
      if (!previous.isRedacted() && !isUnreadableYet(event))
        (parents.has(id) ? parents : byId).set(id, event);
    } else if (event.getRoomId() === room.roomId && isThreadHistoryEvent(event, threadId)) {
      newReplies.add(id);
      byId.set(id, event);
    }
  }
  [...(own.edits ?? []), ...(prefix?.edits ?? []), ...observed].forEach(addEdit);
  return summarizeThreadConversationCost(
    [...parents.values(), ...[...byId.values()].sort(compareThreadRenderOrder)],
    {
      historyComplete:
        own.complete && prefix?.complete === true && parents.size === prefix.events.length,
      ignoredUserIds,
      isTrustedSender: (sender) => isMindroomAgentUserIdForViewer(sender, viewerId),
      getEdits: (event) => {
        const id = event.getId();
        if (!id) return [];
        const candidates = edits.get(id) ?? [];
        if (newReplies.has(id))
          return [...candidates, ...collectMessageEdits(id, event, undefined)];
        const bundled = applied.get(id);
        return bundled ? [bundled, ...candidates] : candidates;
      },
    }
  );
};

/** Draft Details can see only the rows shown before the fork point, never the rest of the source. */
export const summarizeForkDraftCost = (
  { mx, room, viewerId, ignoredUserIds }: CostArgs,
  events: readonly MatrixEvent[]
) =>
  summarizeThreadConversationCost(
    events.filter((event) => resolveHopRoom(mx, room, event.getRoomId() ?? room.roomId)),
    {
      historyComplete: false,
      ignoredUserIds,
      isTrustedSender: (sender) => isMindroomAgentUserIdForViewer(sender, viewerId),
      getEdits: (event) => {
        const id = event.getId();
        if (!id) return [];
        const owner = resolveHopRoom(mx, room, event.getRoomId() ?? room.roomId);
        const timeline =
          owner?.getThread(ownThreadId(event) ?? id)?.timelineSet ??
          owner?.getUnfilteredTimelineSet?.();
        return collectMessageEdits(id, event, timeline, getSyncedEdit(id));
      },
    }
  );

/** Keep a detached read current using events actually received while the Details are open. */
export const watchConversationCost = (
  args: Omit<HistoryArgs, 'isCurrent'> & Viewer,
  signal: AbortSignal,
  publish: (read: CostRead) => void
) => {
  if (signal.aborted) return;
  const { mx, room, threadId, liveEvents = [] } = args;
  const rooms = new Set([room.roomId]);
  const observed = new Map<string, MatrixEvent>();
  const arrived = new Set<string>();
  const redacted = new Set<string>();
  let history: ConversationHistory | undefined;
  let generation = 0;
  let queued = false;
  let reload = false;
  let status: CostRead['status'];
  let unwatchCopies = () => {};
  const emit = () => {
    if (!history || signal.aborted) return;
    const held = new Set(
      [...(history.own.events ?? []), ...(history.prefix?.events ?? [])].map((event) =>
        event.getId()
      )
    );
    publish({
      cost: summarizeConversationHistory(
        args,
        history,
        [...observed].flatMap(([id, event]) =>
          arrived.has(id) || held.has(id) || event.getRelation()?.rel_type === RelationType.Replace
            ? [event]
            : []
        )
      ),
      status,
    });
  };
  const read = async (revalidate: boolean) => {
    const version = ++generation;
    const isCurrent = () => !signal.aborted && generation === version;
    unwatchCopies();
    status = 'loading';
    if (revalidate) history = undefined;
    if (history) emit();
    else publish({ status });
    const result = await readThreadConversationHistory({
      ...args,
      isCurrent,
      revalidate,
      redactions: [...observed.values()].filter((event) => event.isRedaction()),
      onRoom: (id) => rooms.add(id),
    }).catch(() => undefined);
    if (!isCurrent()) return;
    history = result ?? history;
    status =
      result?.own.unavailable || result?.prefix?.unavailable
        ? 'unavailable'
        : result?.own.complete && result.prefix?.complete
          ? undefined
          : 'failed';
    if (!history) {
      publish({ status });
      return;
    }
    const held = new Set(
      [
        ...history.own.events,
        ...(history.prefix?.events ?? []),
        ...(history.own.edits ?? []),
        ...(history.prefix?.edits ?? []),
      ]
        .flatMap((event) => [event, getAppliedEdit(event) ?? event])
        .filter(isUnreadableYet)
    );
    const onKey = (event: MatrixEvent) => {
      // A newly readable fork root can reveal a parent the first read could not follow.
      if (
        !isUnreadableYet(event) &&
        event.getRelation()?.rel_type !== RelationType.Replace &&
        !event.getRelation() &&
        status === 'failed'
      )
        update(true);
      else emit();
    };
    held.forEach((event) => event.on(MatrixEventEvent.Decrypted, onKey));
    unwatchCopies = () => held.forEach((event) => event.off(MatrixEventEvent.Decrypted, onKey));
    emit();
  };
  const update = (invalidate = false) => {
    if (invalidate) {
      generation += 1;
      reload = true;
    }
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (signal.aborted) return;
      if (reload) {
        reload = false;
        void read(true);
      } else emit();
    });
  };
  const observe = (event: MatrixEvent, arrival: boolean) => {
    const id = event.getId();
    const roomId = event.getRoomId();
    if (!id || !roomId || !rooms.has(roomId) || redacted.has(id)) return;
    const relation = event.getRelation();
    const target = event.isRedaction() ? event.getAssociatedId() : relation?.event_id;
    const rows = [...(history?.own.events ?? []), ...(history?.prefix?.events ?? [])];
    const held = (candidate: string | undefined) =>
      !!candidate && rows.some((row) => row.getId() === candidate && row.getRoomId() === roomId);
    if (event.isRedaction()) {
      if (observed.has(id)) return;
      if (
        !target ||
        (history &&
          !held(target) &&
          !observed.has(target) &&
          ![...(history.own.edits ?? []), ...(history.prefix?.edits ?? [])].some(
            (edit) => edit.getId() === target
          ) &&
          !rows.some(
            (row) =>
              getAppliedEdit(row)?.getId() === target ||
              getSerializedReplacementEventId(row) === target
          ))
      )
        return;
      observed.delete(target);
      arrived.delete(target);
      redacted.add(target);
      observed.set(id, event);
      update(true);
      return;
    }
    if (
      ((status === 'loading' || !history) && relation?.rel_type === RelationType.Replace) ||
      (roomId === room.roomId && isThreadHistoryEvent(event, threadId)) ||
      held(id) ||
      (relation?.rel_type === RelationType.Replace &&
        (held(target) || (target && observed.has(target))))
    ) {
      if (arrival) arrived.add(id);
      observed.set(id, event);
      update();
    }
  };
  const onEvent = (event: MatrixEvent) => observe(event, true);
  const onDecrypted = (event: MatrixEvent) => {
    // A late key for a stale pre-read edit cannot add that edit to exhausted server history.
    if (
      event.getRelation()?.rel_type !== RelationType.Replace ||
      observed.has(event.getId() ?? '') ||
      [
        ...(history?.own.edits ?? []),
        ...(history?.prefix?.edits ?? []),
        ...(history?.own.events ?? []).flatMap((row) => getAppliedEdit(row) ?? []),
        ...(history?.prefix?.events ?? []).flatMap((row) => getAppliedEdit(row) ?? []),
      ].some((edit) => edit.getId() === event.getId())
    )
      observe(event, false);
  };
  const onReset = (resetRoom: Room | undefined) => {
    if (!resetRoom || !rooms.has(resetRoom.roomId)) return;
    observed.clear();
    arrived.clear();
    redacted.clear();
    update(true);
  };
  const onMembership = (changedRoom: Room) => {
    if (rooms.has(changedRoom.roomId)) update(true);
  };
  mx.on(ClientEvent.Event, onEvent);
  mx.on(MatrixEventEvent.Decrypted, onDecrypted);
  mx.on(RoomEvent.Redaction, onEvent);
  mx.on(RoomEvent.TimelineReset, onReset);
  mx.on(RoomEvent.MyMembership, onMembership);
  mx.on(ClientEvent.Room, onMembership);
  signal.addEventListener(
    'abort',
    () => {
      unwatchCopies();
      mx.off(ClientEvent.Event, onEvent);
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
      mx.off(RoomEvent.Redaction, onEvent);
      mx.off(RoomEvent.TimelineReset, onReset);
      mx.off(RoomEvent.MyMembership, onMembership);
      mx.off(ClientEvent.Room, onMembership);
    },
    { once: true }
  );

  // While the detached read runs, show a lower bound from the displayed thread slice.
  const own = liveEvents.filter((event) => isThreadHistoryEvent(event, threadId));
  const timeline = room.getThread(threadId)?.timelineSet ?? room.getUnfilteredTimelineSet?.();
  history = {
    own: {
      events: own,
      complete: false,
      edits: own.flatMap((event) => {
        const id = event.getId();
        return id ? collectMessageEdits(id, event, timeline, getSyncedEdit(id)) : [];
      }),
    },
    prefix: undefined,
  };
  void read(false);
};
