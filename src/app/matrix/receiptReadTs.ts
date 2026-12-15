import {
  ClientEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  ThreadEvent,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { MAIN_ROOM_TIMELINE, ReceiptType } from 'matrix-js-sdk/lib/@types/read_receipts';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { isRecord } from '../lib/isRecord';
import {
  ingestReceiptTargetTs,
  isThreadReceipt,
  prepareReceiptTargetTs,
  preserveOwnThreadTarget,
  receiptTargetEvents,
  receiptTargetThreadId,
  trustedReceiptTargetTs,
} from './client/savedSyncReceipts';
import { getFinishingEdit, getSyncedEdit } from './client/syncedEdits';

// The event each of the user's unthreaded receipts names, by the receipt the SDK keeps; the SDK
// keeps only when the server took an unthreaded receipt.
const unthreadedReceiptEvents = new WeakMap<object, string>();

// The user's newest receipt of each type in each context of a room: unthreaded (''), the main
// timeline (`main`) or a thread (its root). The server keeps one receipt per context and type and
// only moves it forward, so the newest one taken in a context reads furthest there. The SDK keeps
// one receipt per type for unthreaded and `main` receipts together, and one unthreaded receipt of
// either type, the newest taken: a stale device's older receipt, taken later, replaced a newer one.
type SeenReceipt = {
  eventId: string;
  ts: number;
  type: string;
  data: Record<string, unknown>;
  targetTs?: number | undefined;
};
const readTypes = [ReceiptType.Read, ReceiptType.ReadPrivate];
const seenReceipts = new WeakMap<Room, Map<string, SeenReceipt>>();
const seenReceiptKey = (userId: string, type: string, threadId: string) =>
  `${userId}\n${type}\n${threadId}`;

const seenTargetTs = (room: Room, userId: string, threadId: string, id: string) => {
  for (const type of readTypes) {
    const receipt = seenReceipts.get(room)?.get(seenReceiptKey(userId, type, threadId));
    if (receipt?.eventId === id && receipt.targetTs !== undefined) return receipt.targetTs;
  }
  return undefined;
};

// At most one outgoing candidate per receipt scope. A send alone is not a saved receipt.
type OutgoingTarget = { eventId: string; ts: number };
const outgoing = new WeakMap<Room, Map<string, OutgoingTarget>>();
export const prepareThreadReceiptTarget = (
  room: Room,
  type: ReceiptType,
  threadId: string,
  event: MatrixEvent,
  parent?: MatrixEvent
) => {
  const eventId = event.getId();
  const ts = event.getTs();
  if (!eventId || event.status || !Number.isFinite(ts)) return;
  const find = threadTargetLookup(
    room.getThread?.(threadId),
    (id) => (parent?.getId() === id ? parent : room.findEventById?.(id))?.event
  );
  if (receiptTargetThreadId(room.roomId, event.event, find) !== threadId) return;
  const candidates = outgoing.get(room) ?? new Map<string, OutgoingTarget>();
  outgoing.set(room, candidates);
  candidates.set(seenReceiptKey(room.myUserId, type, threadId), { eventId, ts });
};

type TargetLookup = (id: string) => Record<string, unknown> | undefined;

/** Search only the affected thread for detached bundles and retained edits, after held events. */
const threadTargetLookup =
  (thread: Thread | null | undefined, findHeld: TargetLookup): TargetLookup =>
  (id: string) => {
    const held = findHeld(id);
    if (held) return held;
    for (const event of [thread?.rootEvent, thread?.replyToEvent, ...(thread?.events ?? [])]) {
      if (!event?.event || event.status) continue;
      if (event.getId() === id) return event.event;
      for (const target of receiptTargetEvents(event.event)) {
        if (target.event_id === id) return target;
      }
      const edit = [
        event.replacingEvent(),
        getSyncedEdit(event.getId()!),
        getFinishingEdit(event),
      ].find((target) => target?.getId() === id && !target.status && !target.isRedacted());
      if (edit) return edit.event;
    }
    return undefined;
  };

const threadTargetTs = (
  roomId: string | undefined,
  threadId: string,
  id: string,
  find: TargetLookup
) => {
  const raw = find(id);
  const owner = receiptTargetThreadId(roomId, raw, find);
  const ts = raw?.origin_server_ts;
  return {
    owner,
    ts: owner === threadId && typeof ts === 'number' && Number.isFinite(ts) ? ts : undefined,
  };
};

function* ownReceipts(receiptEvent: MatrixEvent, userId: string) {
  for (const [eventId, byType] of Object.entries(receiptEvent.getContent())) {
    if (!isRecord(byType)) continue;
    for (const type of readTypes) {
      const byUser = byType[type];
      const data = isRecord(byUser) ? byUser[userId] : undefined;
      if (isRecord(data)) yield { receiptEvent, eventId, type, data };
    }
  }
}

const scopedTargetTs = (
  room: Room,
  userId: string,
  threadId: string,
  { eventId, type }: Pick<SeenReceipt, 'eventId' | 'type'>,
  held: MatrixEvent | undefined
) => {
  const candidate = outgoing.get(room)?.get(seenReceiptKey(userId, type, threadId));
  const known =
    seenTargetTs(room, userId, threadId, eventId) ??
    (candidate?.eventId === eventId ? candidate.ts : undefined);
  if (known !== undefined || !isThreadReceipt(threadId)) return known;
  const thread = room.getThread?.(threadId);
  const find = threadTargetLookup(
    thread,
    (id) =>
      (thread?.findEventById?.(id) ?? (id === eventId ? held : room.findEventById?.(id)))?.event
  );
  return threadTargetTs(room.roomId, threadId, eventId, find).ts;
};

const namedTargetTs = (room: Room, eventId: string) => {
  for (const receipt of namedEvents.get(room)?.asked.get(eventId) ?? []) {
    if (receipt.targetTs !== undefined) return receipt.targetTs;
  }
  return undefined;
};

/** Prepare proofs before any receipt in the batch replaces their source. */
const prepareReceiptBatch = (room: Room, events: MatrixEvent[]) => {
  const userId = room.myUserId;
  const receipts = events.flatMap((event) =>
    event.getType() === 'm.receipt' ? [...ownReceipts(event, userId)] : []
  );
  const unthreaded = receipts.filter(({ data }) => !isThreadReceipt(data.thread_id));
  const targets = new Map(unthreaded.map(({ eventId }) => [eventId, namedTargetTs(room, eventId)]));
  for (const receipt of receipts) {
    const { receiptEvent, eventId, data } = receipt;
    const lend = targets.has(eventId) && targets.get(eventId) === undefined;
    let ts = trustedReceiptTargetTs(receiptEvent.event, data);
    if (ts === undefined && isThreadReceipt(data.thread_id)) {
      // Preserve validated positions across types within this thread. Only resolve other
      // evidence early if an unthreaded receipt also needs it.
      ts = lend
        ? scopedTargetTs(room, userId, data.thread_id, receipt, room.findEventById(eventId))
        : seenTargetTs(room, userId, data.thread_id, eventId);
      if (ts !== undefined) prepareReceiptTargetTs(data, ts);
    }
    if (lend && ts !== undefined) targets.set(eventId, ts);
  }
  for (const { receiptEvent, eventId, data } of unthreaded) {
    const ts = targets.get(eventId);
    if (ts !== undefined && trustedReceiptTargetTs(receiptEvent.event, data) === undefined)
      prepareReceiptTargetTs(data, ts);
  }
};

const rememberReceipts = (
  receiptEvent: MatrixEvent,
  room: Room,
  userId: string | null,
  synthetic: boolean
): void => {
  if (!userId) return;
  const seen = synthetic ? undefined : (seenReceipts.get(room) ?? new Map<string, SeenReceipt>());
  if (seen) seenReceipts.set(room, seen);
  for (const entry of ownReceipts(receiptEvent, userId)) {
    const { eventId, type, data } = entry;
    const threadId = typeof data.thread_id === 'string' ? data.thread_id : '';
    if (data.thread_id === undefined) unthreadedReceiptEvents.set(data, eventId);
    // The SDK already tracks optimistic reads. Only server receipts can advance saved proof.
    if (!seen) continue;
    const key = seenReceiptKey(userId, type, threadId);
    const previous = seen.get(key);
    const preparedTs = ingestReceiptTargetTs(receiptEvent.event, data);
    const ts = typeof data.ts === 'number' ? data.ts : 0;
    if (previous && previous.ts > ts) continue;
    const held = room.findEventById?.(eventId);
    const kept = namedEventsOf(room);
    let targetTs = preparedTs ?? scopedTargetTs(room, userId, threadId, entry, held);
    if (isThreadReceipt(threadId)) {
      if (targetTs !== undefined) preserveThreadProof(room, entry, targetTs);
    } else {
      targetTs ??= namedTargetTs(room, eventId);
    }
    const candidates = outgoing.get(room);
    if (candidates?.get(key)?.eventId === eventId) candidates.delete(key);
    const receipt = { eventId, ts, type, data, targetTs };
    seen.set(key, receipt);
    if (!kept) continue;
    if (previous) {
      const entries = kept.asked.get(previous.eventId);
      entries?.delete(previous);
      if (!entries?.size) {
        kept.asked.delete(previous.eventId);
        kept.held.delete(previous.eventId);
      }
    }
    const entries = kept.asked.get(eventId) ?? new Set<SeenReceipt>();
    kept.asked.set(eventId, entries);
    entries.add(receipt);
    if (held) kept.held.add(eventId);
  }
};

const receiptClients = new WeakSet<MatrixClient>();
let keepsReceiptBatches = false;

// Keep the permanent wrapper out of the client listener scope so it cannot retain a client.
const installReceiptBatchHook = (): void => {
  if (keepsReceiptBatches) return;
  keepsReceiptBatches = true;
  const sdkAddEphemeralEvents = Room.prototype.addEphemeralEvents;
  // Prepare proof without changing the order of the SDK's receipt notifications.
  Room.prototype.addEphemeralEvents = function (this: Room, events: MatrixEvent[]) {
    if (receiptClients.has(this.client)) prepareReceiptBatch(this, events);
    sdkAddEphemeralEvents.call(this, events);
  };
};

/** Capture before receipt and hydration listeners update their views. */
export const keepUnthreadedReceiptEvents = (mx: MatrixClient): (() => void) => {
  installReceiptBatchHook();
  receiptClients.add(mx);
  const onReceipt = (event: MatrixEvent, room: Room, synthetic?: boolean) =>
    rememberReceipts(event, room, mx.getUserId(), synthetic === true);
  const observe = (event: MatrixEvent) => {
    const room = mx.getRoom(event.getRoomId());
    if (room) captureReceiptTargets(room, event);
  };
  mx.prependListener(RoomEvent.Receipt, onReceipt);
  mx.prependListener(ClientEvent.Event, observe);
  mx.prependListener(MatrixEventEvent.Replaced, observe);
  return () => {
    receiptClients.delete(mx);
    mx.removeListener(RoomEvent.Receipt, onReceipt);
    mx.removeListener(ClientEvent.Event, observe);
    mx.removeListener(MatrixEventEvent.Replaced, observe);
  };
};

// Index active receipts by target ID so ordinary event hydration touches only matching receipts.
type NamedEvents = { asked: Map<string, Set<SeenReceipt>>; held: Set<string>; version: number };
const namedEvents = new WeakMap<Room, NamedEvents>();

const preserveThreadProof = (
  room: Room,
  { eventId, type, data }: Pick<SeenReceipt, 'eventId' | 'type' | 'data'>,
  ts: number
) => {
  const kept = namedEvents.get(room);
  if (kept) {
    for (const receipt of kept.asked.get(eventId) ?? []) {
      if (isThreadReceipt(receipt.data.thread_id) || receipt.targetTs !== undefined) continue;
      receipt.targetTs = ts;
      kept.version += 1;
    }
  }
  preserveOwnThreadTarget(room, eventId, type, data, ts);
};

/** Invalidates cached boundaries when hydration or a reset changes named events. */
export const receiptEventsVersion = (room: Room): number => namedEvents.get(room)?.version ?? 0;

const proofHydrated = new WeakMap<MatrixClient, (roomId: string) => void>();

/** Hydration can change a read boundary without a new sync or receipt. */
export const onReceiptProofHydrated = (mx: MatrixClient, notify: (roomId: string) => void) => {
  proofHydrated.set(mx, notify);
  return () => {
    proofHydrated.delete(mx);
  };
};

/** Capture evidence brought by timeline events or local cache hydration, never by reads. */
export const captureReceiptTargets = (room: Room, event: MatrixEvent) => {
  const kept = namedEvents.get(room);
  if (!kept?.asked.size || event.status || !event.getId()) return;
  const targets = [...receiptTargetEvents(event.event)];
  const replacement = event.replacingEvent();
  if (replacement && !replacement.status) targets.push(replacement.event);
  const before = kept.version;
  for (const raw of targets) {
    const { event_id: id, origin_server_ts: ts } = raw;
    if (typeof id !== 'string' || typeof ts !== 'number' || !Number.isFinite(ts)) continue;
    for (const receipt of kept.asked.get(id) ?? []) {
      const threadId = receipt.data.thread_id;
      if (!isThreadReceipt(threadId) || receipt.targetTs === ts) continue;
      const find = threadTargetLookup(
        room.getThread(threadId),
        (parent) =>
          targets.find((target) => target.event_id === parent) ?? room.findEventById(parent)?.event
      );
      if (receiptTargetThreadId(room.roomId, raw, find) !== threadId) continue;
      receipt.targetTs = ts;
      kept.version += 1;
      preserveThreadProof(room, receipt, ts);
    }
  }
  if (kept.version !== before) proofHydrated.get(room.client)?.(room.roomId);
};

/** Whether the room looks events up in `timelineSet`: not in its lists of threads. */
const holdsEvents = (room: Room, timelineSet: EventTimelineSet): boolean =>
  !(room.threadsTimelineSets as readonly EventTimelineSet[]).includes(timelineSet);

const namedEventsOf = (room: Room): NamedEvents | undefined => {
  const known = namedEvents.get(room);
  if (known) return known;
  // Room stand-ins in tests often tell nothing of their events, so nothing is kept for them.
  if (typeof room.prependListener !== 'function') return undefined;
  const kept: NamedEvents = { asked: new Map(), held: new Set(), version: 0 };
  // First, so the views that update on an event read the new count.
  const countNamed = (event: MatrixEvent) => {
    const eventId = event.getId() ?? '';
    if (!kept.asked.has(eventId)) return;
    kept.version += 1;
    if (room.findEventById(eventId)) kept.held.add(eventId);
    else kept.held.delete(eventId);
  };
  room.prependListener(RoomEvent.Timeline, (event, _room, _toStart, _removed, data) => {
    // A reply moves its thread's root in the lists of threads, which hold no event for lookups.
    captureReceiptTargets(room, event);
    if (holdsEvents(room, data.timeline.getTimelineSet())) countNamed(event);
  });
  room.prependListener(RoomEvent.LocalEchoUpdated, countNamed);
  room.prependListener(RoomEvent.KnownEventsChanged, (_room, eventIds) => {
    for (const eventId of eventIds) {
      if (!kept.asked.has(eventId)) continue;
      kept.version += 1;
      const event = room.findEventById(eventId);
      if (event) {
        captureReceiptTargets(room, event);
        kept.held.add(eventId);
      } else kept.held.delete(eventId);
    }
  });
  // The timeline has started over by now, and tells nothing of the events it dropped.
  room.prependListener(RoomEvent.TimelineReset, () => {
    const lost = [...kept.held].filter((eventId) => !room.findEventById(eventId));
    if (lost.length === 0) return;
    lost.forEach((eventId) => kept.held.delete(eventId));
    kept.version += 1;
  });
  room.prependListener(ThreadEvent.Delete, () => {
    kept.version += 1;
  });
  namedEvents.set(room, kept);
  return kept;
};

/** Only for one synchronous build. Null remembers a miss without caching its timestamp fallback. */
export type RoomReceiptLookup = {
  room: Room;
  targets: Map<string, MatrixEvent | null>;
  /** Count and time SDK room fallbacks; cache hits include reuse of misses. */
  stats?: { receipt_ms: number; receipt_lookups: number; receipt_cache_hits: number };
};

const findRoomReceiptEvent = (room: Room, eventId: string, lookup?: RoomReceiptLookup) => {
  if (!lookup || lookup.room !== room) return room?.findEventById?.(eventId);
  const { targets, stats } = lookup;
  const cached = targets.get(eventId);
  if (cached !== undefined) {
    if (stats) stats.receipt_cache_hits += 1;
    return cached;
  }
  const startedAt = stats ? performance.now() : 0;
  const event = room.findEventById?.(eventId) ?? null;
  if (stats) {
    stats.receipt_ms += performance.now() - startedAt;
    stats.receipt_lookups += 1;
  }
  targets.set(eventId, event);
  return event;
};

/** Main and unthreaded receipts retain their time fallback when the target is unknown. */
export const receiptReadTs = (
  room: Room,
  context: Room | Thread,
  eventId: string | undefined,
  takenTs: number,
  lookup?: RoomReceiptLookup
): number => {
  if (!eventId) return takenTs;
  // Optional calls here and below: room and thread stand-ins in tests often lack receipts, events
  // or, for a thread, its room.
  const named =
    (context === room ? undefined : context.findEventById?.(eventId)) ??
    findRoomReceiptEvent(room, eventId, lookup);
  return (
    named?.getTs() ??
    [...(namedEvents.get(room)?.asked.get(eventId) ?? [])].find(
      (r) => !isThreadReceipt(r.data.thread_id) && r.targetTs !== undefined
    )?.targetTs ??
    takenTs
  );
};

const maxOf = (...values: Array<number | undefined>): number | undefined => {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length > 0 ? Math.max(...known) : undefined;
};

const unthreadedReceipts = (room: Room, userId: string) => {
  const seen = seenReceipts.get(room);
  const receipts: { eventId: string | undefined; ts: number }[] = [];
  for (const type of readTypes) {
    const receipt = seen?.get(seenReceiptKey(userId, type, ''));
    if (receipt) receipts.push(receipt);
  }
  const sdk = room?.getLastUnthreadedReceiptFor?.(userId);
  if (sdk) receipts.push({ eventId: unthreadedReceiptEvents.get(sdk), ts: sdk.ts });
  return receipts;
};

/** How far the user's unthreaded receipts read every context of the room. */
export const unthreadedReceiptReadTs = (
  room: Room,
  userId: string,
  context: Room | Thread = room,
  lookup?: RoomReceiptLookup
): number | undefined =>
  maxOf(
    ...unthreadedReceipts(room, userId).map(({ eventId, ts }) =>
      receiptReadTs(room, context, eventId, ts, lookup)
    )
  );

/** Main-timeline and unthreaded receipts only. */
export const contextReceiptReadTs = (room: Room, userId: string, lookup?: RoomReceiptLookup) => {
  const seen = seenReceipts.get(room);
  return maxOf(
    unthreadedReceiptReadTs(room, userId, room, lookup),
    ...readTypes.map((type) => {
      const main = seen?.get(seenReceiptKey(userId, type, MAIN_ROOM_TIMELINE));
      return main && receiptReadTs(room, room, main.eventId, main.ts, lookup);
    })
  );
};

export const threadedReceiptEventIds = (
  room: Room,
  userId: string,
  threadId: string,
  thread?: Thread | null
) => {
  const ids = new Set<string>();
  for (const type of readTypes) {
    const seen = seenReceipts.get(room)?.get(seenReceiptKey(userId, type, threadId));
    if (seen) ids.add(seen.eventId);
    // An SDK synthetic receipt can mask the real receipt outside the loaded timeline.
    for (const realOnly of [false, true]) {
      const receipt = thread?.getReadReceiptForUserId?.(userId, realOnly, type);
      if (receipt && receipt.data?.thread_id === threadId) ids.add(receipt.eventId);
    }
  }
  return ids;
};

/** Exact threaded evidence only: an unknown target has no read boundary. */
export const exactThreadReceiptState = (
  room: Room,
  userId: string,
  threadId: string,
  {
    thread = room?.getThread?.(threadId),
    lookup,
    knownEvents = [],
    knownTargets,
  }: {
    thread?: Thread | null | undefined;
    lookup?: RoomReceiptLookup | undefined;
    knownEvents?: readonly (MatrixEvent | undefined)[];
    knownTargets?: ReadonlyMap<string, MatrixEvent> | undefined;
  } = {}
) => {
  const readPositions = new Map<string | undefined, number>();
  const advance = (id: string | undefined, ts: number) =>
    readPositions.set(id, Math.max(readPositions.get(id) ?? -Infinity, ts));
  const findHeld = (id: string) =>
    thread?.findEventById?.(id) ??
    findRoomReceiptEvent(room, id, lookup) ??
    knownEvents.find((event) => event?.getId() === id) ??
    knownTargets?.get(id);
  for (const { eventId, ts } of unthreadedReceipts(room, userId)) {
    const held = eventId && findHeld(eventId);
    advance(
      eventId,
      held ? held.getTs() : receiptReadTs(room, thread ?? room, eventId, ts, lookup)
    );
  }
  const find = threadTargetLookup(thread, (id) => findHeld(id)?.event);
  for (const id of threadedReceiptEventIds(room, userId, threadId, thread)) {
    const { owner, ts } = threadTargetTs(room?.roomId ?? thread?.roomId, threadId, id, find);
    const exact =
      ts ?? (owner === undefined ? seenTargetTs(room, userId, threadId, id) : undefined);
    if (exact !== undefined) advance(id, exact);
  }
  return { readPositions, readUpToTs: maxOf(...readPositions.values()) };
};

export type ThreadReceiptState = ReturnType<typeof exactThreadReceiptState>;

/** At a timestamp tie, a receipt on the reply itself does not read its finishing edit. */
export const isAfterThreadReceipt = (
  state: ThreadReceiptState | undefined,
  reply: MatrixEvent,
  finish?: MatrixEvent
): boolean => {
  const boundary = state?.readUpToTs ?? -Infinity;
  const ts = (finish ?? reply).getTs();
  return (
    ts > boundary ||
    (ts === boundary &&
      !!finish &&
      ts === reply.getTs() &&
      !!state?.readPositions.has(reply.getId() ?? '') &&
      !state.readPositions.has(finish.getId() ?? ''))
  );
};
