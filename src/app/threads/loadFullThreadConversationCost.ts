import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixClient,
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
import { isUnreadableYet } from '../matrix/decryptionWaits';
import { collectEmbeddedRelationEventIds, isKnownRedactedEventId } from '../matrix/eventRevision';
import { collectMessageEdits } from '../matrix/room';
import { getSyncedEdit } from '../matrix/client/syncedEdits';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import {
  loadForkHopHistory,
  readThreadHistory,
  type ThreadHistorySources,
} from '../event-store/threads/readThreadHistory';
import { loadThreadForkPrefix, type LoadThreadEvents } from './fork/loadThreadForkPrefix';

type HistoryArgs = Omit<ThreadHistorySources, 'drainToStart'> & {
  threadId: string;
  liveEvents?: readonly MatrixEvent[];
  onRoom?: (roomId: string) => void;
};
type Viewer = { viewerId?: string; ignoredUserIds: ReadonlySet<string> };
type CostArgs = Pick<HistoryArgs, 'mx' | 'room' | 'threadId'> & Viewer;

export const readThreadConversationHistory = async (args: HistoryArgs) => {
  const { threadId, liveEvents, onRoom, ...sources } = args;
  const exact = { ...sources, drainToStart: true };
  const own = await readThreadHistory(exact, threadId, { liveEvents });
  const root = own.events.find((event) => event.getId() === threadId);
  const loadThreadEvents: LoadThreadEvents = (roomId, id, forkPointId) => {
    onRoom?.(roomId);
    return loadForkHopHistory(exact, roomId, id, forkPointId);
  };
  const prefix =
    root && sources.isCurrent()
      ? await loadThreadForkPrefix({ roomId: sources.room.roomId, loadThreadEvents }, root)
      : undefined;
  return { own, prefix, edits: indexEdits([...own.edits, ...(prefix?.edits ?? [])]) };
};

type ConversationHistory = Awaited<ReturnType<typeof readThreadConversationHistory>>;
const editTarget = (event: MatrixEvent) => {
  const relation = event.getRelation();
  return relation?.rel_type === RelationType.Replace ? relation.event_id : undefined;
};
const indexEdits = (events: readonly MatrixEvent[]) => {
  const edits = new Map<string | undefined, MatrixEvent[]>();
  for (const event of events) {
    const target = editTarget(event);
    if (!target) continue;
    const siblings = edits.get(target);
    if (siblings) siblings.push(event);
    else edits.set(target, [event]);
  }
  return edits;
};
const liveEdits = (room: Room, event: MatrixEvent) => {
  const id = event.getId()!;
  const timeline =
    room.getThread(ownThreadId(event) ?? id)?.timelineSet ?? room.getUnfilteredTimelineSet();
  return collectMessageEdits(id, event, timeline, getSyncedEdit(id));
};
const isVisible = (room: Room, event: MatrixEvent, removed?: ReadonlySet<string>) => {
  const id = event.getId();
  return id && !event.isRedacted() && !removed?.has(id) && !isKnownRedactedEventId(room, id);
};

const summarizeRows = (
  { mx, room, viewerId, ignoredUserIds }: CostArgs,
  rows: readonly MatrixEvent[],
  historyComplete: boolean,
  getEdits: (row: MatrixEvent, owner: Room, live?: MatrixEvent) => readonly MatrixEvent[],
  removed?: ReadonlySet<string>
) => {
  const sources = new Map<MatrixEvent, { owner: Room; live?: MatrixEvent }>();
  for (const row of rows) {
    const owner = resolveHopRoom(mx, room, row.getRoomId() ?? room.roomId);
    if (!owner) historyComplete = false;
    if (!owner || !isVisible(owner, row, removed)) continue;
    const known = owner.findEventById(row.getId()!);
    const live = known?.getId() === row.getId() ? known : undefined;
    const shown = live && isUnreadableYet(row) && !isUnreadableYet(live) ? live : row;
    sources.set(shown, { owner, live });
  }
  return summarizeThreadConversationCost([...sources.keys()], {
    historyComplete,
    ignoredUserIds,
    isTrustedSender: (sender) => isMindroomAgentUserIdForViewer(sender, viewerId),
    getEdits: (row) => {
      const { owner, live } = sources.get(row)!;
      return getEdits(row, owner, live).filter(
        (edit) =>
          (edit.getRoomId() ?? owner.roomId) === owner.roomId && isVisible(owner, edit, removed)
      );
    },
  });
};

export const summarizeConversationHistory = (
  args: CostArgs,
  { own, prefix, edits }: ConversationHistory,
  arrivals: readonly MatrixEvent[] = []
) => {
  const { room, threadId } = args;
  const ownIds = new Set(own.events.map((row) => row.getId()));
  const newReplies = arrivals.filter(
    (row) =>
      row.getRoomId() === room.roomId &&
      isThreadHistoryEvent(row, threadId) &&
      !ownIds.has(row.getId())
  );
  const synced = indexEdits(arrivals);
  const ownRows = [...own.events, ...newReplies].sort(compareThreadRenderOrder);
  const rows = [...(prefix?.events ?? []), ...ownRows];
  const getEdits = (row: MatrixEvent, owner: Room, live?: MatrixEvent) => {
    const id = row.getId();
    const candidates = [...(edits.get(id) ?? []), ...(synced.get(id) ?? [])];
    // Snapshot edits own membership; SDK copies can lend keys, not missing edits.
    const pending = new Set(candidates.filter(isUnreadableYet).map((edit) => edit.getId()));
    const added = owner === room && !ownIds.has(id) && isThreadHistoryEvent(row, threadId);
    if (!added && !pending.size) return candidates;
    const fresh = liveEdits(owner, live ?? row);
    return [...candidates, ...fresh.filter((edit) => added || pending.has(edit.getId()))];
  };
  return summarizeRows(args, rows, own.complete && prefix?.complete === true, getEdits);
};

const batched = (signal: AbortSignal, run: () => void) => {
  let queued = false;
  return () => {
    if (queued || signal.aborted) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!signal.aborted) run();
    });
  };
};

const onAbort = (signal: AbortSignal, stop: () => void) =>
  signal.addEventListener('abort', stop, { once: true });

const { BeforeRedaction, Decrypted, Replaced } = MatrixEventEvent;
const sdkChanges = [RoomEvent.Timeline, Replaced, Decrypted] as const;
const syncChanges = [ClientEvent.Event, RoomEvent.Redaction] as const;
const membershipChanges = [ClientEvent.Room, RoomEvent.MyMembership] as const;
const listen = (
  mx: MatrixClient,
  signal: AbortSignal,
  change: (event: MatrixEvent) => void,
  synced = change
) => {
  sdkChanges.forEach((event) => mx.on(event, change));
  syncChanges.forEach((event) => mx.on(event, synced));
  onAbort(signal, () => {
    sdkChanges.forEach((event) => mx.removeListener(event, change));
    syncChanges.forEach((event) => mx.removeListener(event, synced));
  });
};

export const watchConversationCost = (
  args: Omit<HistoryArgs, 'isCurrent' | 'signal'> & Viewer,
  signal: AbortSignal,
  publish: (read: CostRead) => void
) => {
  if (signal.aborted) return;
  const { mx, room, threadId } = args;
  const rooms = new Set<string | undefined>([room.roomId]);
  // Only genuine sync arrivals can extend server-authoritative membership.
  const arrivals = new Map<string, MatrixEvent>();
  const redactions = new Map<string, MatrixEvent>();
  let history: ConversationHistory | undefined;
  let held = new Map<string | undefined, boolean>();
  let read: AbortController | undefined;
  const emit = (snapshot: ConversationHistory) => {
    const { own, prefix } = snapshot;
    if (own.unavailable) return publish({ status: 'unavailable' });
    const complete = own.complete && prefix?.complete;
    const status = prefix?.unavailable ? 'unavailable' : complete ? undefined : 'failed';
    publish({ status, cost: summarizeConversationHistory(args, snapshot, [...arrivals.values()]) });
  };
  const refresh = batched(signal, () => {
    if (read?.signal.aborted) void load(true);
    else if (history) emit(history);
  });
  const invalidate = () => {
    read?.abort();
    history = undefined;
    refresh();
  };
  const load = async (revalidate: boolean) => {
    read = new AbortController();
    const signal = read.signal;
    publish({ status: 'loading' });
    const checkedRedactions = new Map(redactions);
    const result = await readThreadConversationHistory({
      ...args,
      revalidate,
      signal,
      isCurrent: () => !signal.aborted,
      redactions: [...checkedRedactions.values()],
      onRoom: (id) => rooms.add(id),
    }).catch(() => undefined);
    if (signal.aborted) return;
    if (!result) return publish({ status: 'failed' });
    const parts = result.prefix ? [result.own, result.prefix] : [result.own];
    const events = parts.flatMap(({ events, edits }) => [...events, ...(edits ?? [])]);
    held = new Map(
      events.map((event) => [event.getId(), !event.getRelation() && isUnreadableYet(event)])
    );
    for (const id of collectEmbeddedRelationEventIds(events.map((event) => event.event))) {
      if (!held.has(id)) held.set(id, false);
    }
    if (
      [...redactions].some(([id, event]) => held.has(id) && checkedRedactions.get(id) !== event)
    ) {
      invalidate();
      return;
    }
    history = result;
    const copies = new Set(events.filter(isUnreadableYet));
    copies.forEach((event) => event.on(Decrypted, onChange));
    onAbort(signal, () => copies.forEach((event) => event.off(Decrypted, onChange)));
    emit(result);
  };
  const tracks = (id: string | undefined) => !!id && (held.has(id) || arrivals.has(id));
  const ownRow = (event: MatrixEvent) =>
    event.getRoomId() === room.roomId && isThreadHistoryEvent(event, threadId);
  const onChange = (event: MatrixEvent) => {
    const id = event.getId();
    if (!rooms.has(event.getRoomId())) return;
    // A newly readable root can change which fork parents belong to this history.
    if (history && held.get(id) && !isUnreadableYet(event)) invalidate();
    else if (tracks(id) || tracks(editTarget(event)) || ownRow(event)) refresh();
  };
  const onArrival = (event: MatrixEvent) => {
    const id = event.getId();
    if (!id || !rooms.has(event.getRoomId())) return;
    if (event.isRedaction()) {
      const target = event.getAssociatedId();
      if (!target || redactions.get(target)?.getId() === id) return;
      // An SDK bundle on a newly arrived row may have taken the redaction.
      if (history && !tracks(target)) return refresh();
      redactions.set(target, event);
      arrivals.delete(target);
      if (history) invalidate();
      return;
    }
    const target = editTarget(event);
    if (!redactions.has(id) && (ownRow(event) || (target && (!history || tracks(target)))))
      arrivals.set(id, event);
    onChange(event);
  };
  const onReset = (changedRoom: Room | undefined) => {
    if (!rooms.has(changedRoom?.roomId)) return;
    arrivals.clear();
    invalidate();
  };
  const onMembership = (changedRoom: Room) => {
    if (changedRoom.roomId === room.roomId || !rooms.has(changedRoom.roomId)) return;
    arrivals.forEach((event, id) => {
      if (event.getRoomId() === changedRoom.roomId) arrivals.delete(id);
    });
    invalidate();
  };
  listen(mx, signal, onChange, onArrival);
  mx.on(RoomEvent.TimelineReset, onReset);
  membershipChanges.forEach((event) => mx.on(event, onMembership));
  onAbort(signal, () => {
    read?.abort();
    mx.off(RoomEvent.TimelineReset, onReset);
    membershipChanges.forEach((event) => mx.off(event, onMembership));
  });
  void load(false);
};

/** Draft Details follows displayed rows and their edits without loading any source history. */
export const watchForkDraftCost = (
  args: CostArgs,
  rows: readonly MatrixEvent[],
  edits: readonly MatrixEvent[] | undefined,
  historyComplete: boolean,
  signal: AbortSignal,
  publish: (read: CostRead) => void
) => {
  if (signal.aborted) return;
  const { mx } = args;
  const prefixEdits = indexEdits(edits ?? []);
  const removed = new Set<string>();
  let watched = new Set(rows);
  const updates = [Decrypted, Replaced, BeforeRedaction] as const;
  const refresh = batched(signal, () => emit());
  const stop = () =>
    updates.forEach((name) => watched.forEach((event) => event.off?.(name, refresh)));
  const getEdits = (row: MatrixEvent, owner: Room, live?: MatrixEvent) => {
    const candidates = [...(prefixEdits.get(row.getId()) ?? []), ...liveEdits(owner, row)];
    if (live && live !== row) candidates.push(...liveEdits(owner, live));
    candidates.forEach((edit) => watched.add(edit));
    return candidates;
  };
  const emit = () => {
    stop();
    watched = new Set(rows);
    const cost = summarizeRows(args, rows, historyComplete, getEdits, removed);
    updates.forEach((name) => watched.forEach((event) => event.on?.(name, refresh)));
    publish({ cost });
  };
  const onChange = (event: MatrixEvent) => {
    const id = event.isRedaction() ? event.getAssociatedId() : (editTarget(event) ?? event.getId());
    const target = [...watched].some(
      (row) => row.getId() === id && row.getRoomId() === event.getRoomId()
    );
    if (!id || !target) return;
    if (event.isRedaction()) removed.add(id);
    refresh();
  };
  listen(mx, signal, onChange);
  onAbort(signal, stop);
  emit();
};
