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
import { isKnownRedactedEventId } from '../matrix/eventRevision';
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
type CostArgs = Pick<HistoryArgs, 'mx' | 'room' | 'threadId'> & Viewer;

export const readThreadConversationHistory = async ({
  threadId,
  liveEvents,
  onRoom,
  ...sources
}: HistoryArgs) => {
  const exact = { ...sources, drainToStart: true };
  const own = await readThreadHistory(exact, threadId, { liveEvents });
  const root = own.events.find((event) => event.getId() === threadId);
  if (!root || !sources.isCurrent()) return { own };
  const prefix = await loadThreadForkPrefix(
    {
      roomId: sources.room.roomId,
      loadThreadEvents: (roomId, id, forkPointId) => {
        onRoom?.(roomId);
        return loadForkHopHistory(exact, roomId, id, forkPointId);
      },
    },
    root
  );
  return { own, prefix };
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
  { own, prefix }: ConversationHistory,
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
  const newIds = new Set(newReplies.map((row) => row.getId()));
  const edits = indexEdits([...own.edits, ...(prefix?.edits ?? []), ...arrivals]);
  const ownRows = [...own.events, ...newReplies].sort(compareThreadRenderOrder);
  const rows = [...(prefix?.events ?? []), ...ownRows];
  return summarizeRows(
    args,
    rows,
    own.complete && prefix?.complete === true,
    (row, owner, live) => {
      const candidates = edits.get(row.getId()) ?? [];
      // Snapshot edits own membership; SDK copies can lend keys, not missing edits.
      const pending = new Set(candidates.filter(isUnreadableYet).map((edit) => edit.getId()));
      const added = owner === room && newIds.has(row.getId());
      if (!added && !pending.size) return candidates;
      return [
        ...candidates,
        ...liveEdits(owner, live ?? row).filter((edit) => added || pending.has(edit.getId())),
      ];
    }
  );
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

const sdkChanges = [
  RoomEvent.Timeline,
  MatrixEventEvent.Replaced,
  MatrixEventEvent.Decrypted,
] as const;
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
  signal.addEventListener(
    'abort',
    () => {
      sdkChanges.forEach((event) => mx.removeListener(event, change));
      syncChanges.forEach((event) => mx.removeListener(event, synced));
    },
    { once: true }
  );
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
  let held = new Set<string | undefined>();
  let waitingRoots = new Set<string | undefined>();
  let controller: AbortController;
  let loading: boolean;
  let stopKeys = () => {};
  const emit = () => {
    if (!history) return publish({ status: 'failed' });
    const { own, prefix } = history;
    if (own.unavailable) return publish({ status: 'unavailable' });
    const status =
      prefix?.unavailable
        ? 'unavailable'
        : own.complete && prefix?.complete
          ? undefined
          : 'failed';
    publish({ status, cost: summarizeConversationHistory(args, history, [...arrivals.values()]) });
  };
  const load = async (revalidate: boolean) => {
    const read = new AbortController();
    controller = read;
    loading = true;
    stopKeys();
    publish({ status: 'loading' });
    const isCurrent = () => !read.signal.aborted;
    const result = await readThreadConversationHistory({
      ...args,
      revalidate,
      isCurrent,
      signal: read.signal,
      redactions: [...redactions.values()],
      onRoom: (id) => rooms.add(id),
    }).catch(() => undefined);
    if (!isCurrent()) return;
    loading = false;
    history = result;
    const rows = [...(result?.own.events ?? []), ...(result?.prefix?.events ?? [])];
    const events = [...rows, ...(result?.own.edits ?? []), ...(result?.prefix?.edits ?? [])];
    held = new Set(events.map((event) => event.getId()));
    waitingRoots = new Set(
      rows.filter((row) => !row.getRelation() && isUnreadableYet(row)).map((row) => row.getId())
    );
    const copies = new Set(events.filter(isUnreadableYet));
    copies.forEach((event) => event.on(MatrixEventEvent.Decrypted, onChange));
    stopKeys = () => copies.forEach((event) => event.off(MatrixEventEvent.Decrypted, onChange));
    emit();
  };
  const refresh = batched(signal, () => {
    if (controller.signal.aborted) void load(true);
    else if (!loading) emit();
  });
  const invalidate = () => {
    controller.abort();
    refresh();
  };
  const tracks = (id: string | undefined) => !!id && (held.has(id) || arrivals.has(id));
  const ownRow = (event: MatrixEvent) =>
    event.getRoomId() === room.roomId && isThreadHistoryEvent(event, threadId);
  const onChange = (event: MatrixEvent) => {
    const id = event.getId();
    if (!rooms.has(event.getRoomId())) return;
    // A newly readable root can change which fork parents belong to this history.
    if (!isUnreadableYet(event) && waitingRoots.delete(id)) invalidate();
    else if (tracks(id) || tracks(editTarget(event)) || ownRow(event)) refresh();
  };
  const onArrival = (event: MatrixEvent) => {
    const id = event.getId();
    if (!id || !rooms.has(event.getRoomId())) return;
    if (event.isRedaction()) {
      const target = event.getAssociatedId();
      if (!target || redactions.get(target)?.getId() === id) return;
      if (history && !loading && !tracks(target)) {
        refresh(); // An SDK bundle on a newly arrived row may have taken the redaction.
        return;
      }
      redactions.set(target, event);
      arrivals.delete(target);
      invalidate();
      return;
    }
    const target = editTarget(event);
    if (!redactions.has(id) && (ownRow(event) || (target && (loading || tracks(target)))))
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
  signal.addEventListener(
    'abort',
    () => {
      controller.abort();
      stopKeys();
      mx.off(RoomEvent.TimelineReset, onReset);
      membershipChanges.forEach((event) => mx.off(event, onMembership));
    },
    { once: true }
  );
  void load(false);
};

/** Draft Details follows displayed rows and their edits without loading any source history. */
export const watchForkDraftCost = (
  args: CostArgs,
  rows: readonly MatrixEvent[],
  edits: readonly MatrixEvent[] | undefined,
  signal: AbortSignal,
  publish: (read: CostRead) => void
) => {
  if (signal.aborted) return;
  const { mx } = args;
  const prefixEdits = indexEdits(edits ?? []);
  const removed = new Set<string>();
  let watched = new Set(rows);
  const updates = [
    MatrixEventEvent.Decrypted,
    MatrixEventEvent.Replaced,
    MatrixEventEvent.BeforeRedaction,
  ] as const;
  const refresh = batched(signal, () => emit());
  const stop = () =>
    updates.forEach((name) => watched.forEach((event) => event.off?.(name, refresh)));
  const emit = () => {
    stop();
    watched = new Set(rows);
    const cost = summarizeRows(
      args,
      rows,
      false,
      (row, owner, live) => {
        const candidates = [
          ...(prefixEdits.get(row.getId()) ?? []),
          ...liveEdits(owner, row),
          ...(live && live !== row ? liveEdits(owner, live) : []),
        ];
        candidates.forEach((edit) => watched.add(edit));
        return candidates;
      },
      removed
    );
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
  signal.addEventListener('abort', stop, { once: true });
  emit();
};
