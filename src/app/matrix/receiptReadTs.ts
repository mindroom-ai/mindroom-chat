import {
  ClientEvent,
  MatrixEventEvent,
  type Room,
  RoomEvent,
  ThreadEvent,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { MAIN_ROOM_TIMELINE, ReceiptType } from 'matrix-js-sdk/lib/@types/read_receipts';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { isRecord } from '../lib/isRecord';
import { isClientClosed, onClientClose } from './client/closeClient';
import { readSavedReceiptEventTs } from './client/savedSyncReceipts';
import { scopedReceiptAcks } from './scopedReceiptAcks';
import {
  confirmedReceiptTarget,
  receiptTargetEvents,
  receiptTargetThreadId,
  threadTargetLookup,
} from './receiptTargets';
import {
  getRoomReceiptTargetTs,
  getThreadReceiptTargetTs,
  onThreadReceiptTargetsChange,
  rememberThreadReceiptTargets,
} from './threadReceiptTargets';

// The event each of the user's unthreaded receipts names, by the receipt the SDK keeps; the SDK
// keeps only when the server took an unthreaded receipt.
const unthreadedReceiptEvents = new WeakMap<object, string>();

// The SDK combines some receipts across scopes and types. Keep each acknowledged scope and type
// separately, so an older read on another device cannot mask a newer one.
type SeenReceipt = { eventId: string; ts: number; threadId: string };
const readTypes = [ReceiptType.Read, ReceiptType.ReadPrivate];
const savedReceiptEventTs = new WeakMap<Room, Map<string, number>>();
const seenReceiptKey = (userId: string, type: string, threadId: string) =>
  `${userId}\n${type}\n${threadId}`;

function* ownReceipts(receiptEvent: MatrixEvent, userId: string) {
  for (const [eventId, byType] of Object.entries(receiptEvent.getContent())) {
    if (!isRecord(byType)) continue;
    for (const type of readTypes) {
      const byUser = byType[type];
      const data = isRecord(byUser) ? byUser[userId] : undefined;
      if (isRecord(data)) yield { eventId, type, data };
    }
  }
}

const rememberReceipts = (
  receiptEvent: MatrixEvent,
  room: Room,
  userId: string,
  synthetic: boolean
) => {
  const targets: Parameters<typeof rememberThreadReceiptTargets>[2] = [];
  for (const { eventId, type, data } of ownReceipts(receiptEvent, userId)) {
    if (data.thread_id === undefined) unthreadedReceiptEvents.set(data, eventId);
    // Only acknowledged receipts can replace the receipts we keep following as events hydrate.
    if (synthetic) continue;
    // A saved threaded receipt can carry the timestamp a later unthreaded receipt needs.
    // This map resolves room receipt timestamps; it never proves thread ownership.
    const savedTs = readSavedReceiptEventTs(data);
    if (savedTs !== undefined) {
      const saved = savedReceiptEventTs.get(room) ?? new Map<string, number>();
      saved.set(eventId, savedTs);
      savedReceiptEventTs.set(room, saved);
    }
    const threadId = typeof data.thread_id === 'string' ? data.thread_id : '';
    const kept = namedEventsOf(room);
    const key = seenReceiptKey(userId, type, threadId);
    const previous = kept.seen.get(key);
    const ts = typeof data.ts === 'number' ? data.ts : 0;
    if (previous && previous.ts > ts) continue;
    const held = room.findEventById?.(eventId);
    if (threadId.startsWith('$')) {
      const thread = room.getThread?.(threadId);
      const find = threadTargetLookup(thread, (id) =>
        confirmedReceiptTarget(
          thread?.findEventById?.(id) ?? (id === eventId ? held : room.findEventById?.(id))
        )
      );
      const raw = find(eventId);
      targets.push({ threadId, raw, find, alreadyHeld: !!raw && raw === held?.event });
    }
    const receipt = { eventId, ts, threadId };
    kept.seen.set(key, receipt);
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
  if (targets.length) rememberThreadReceiptTargets(userId, room.roomId, targets);
};

/** Capture before receipt and hydration listeners update their views. */
export const keepUnthreadedReceiptEvents = (mx: MatrixClient): (() => void) => {
  const userId = mx.getUserId();
  if (!userId || isClientClosed(mx)) return () => undefined;
  const onReceipt = (event: MatrixEvent, room: Room, synthetic?: boolean) => {
    if (!isClientClosed(mx)) rememberReceipts(event, room, userId, synthetic === true);
  };
  const observe = (event: MatrixEvent) => {
    const room = mx.getRoom(event.getRoomId());
    if (room) captureReceiptTargets(room, event);
  };
  const stopTargets = onThreadReceiptTargetsChange(userId, (roomId) => {
    const room = mx.getRoom(roomId);
    if (!room) return;
    namedEventsOf(room).version += 1;
    proofHydrated.get(mx)?.forEach((notify) => notify(roomId));
  });
  mx.prependListener(RoomEvent.Receipt, onReceipt);
  mx.prependListener(ClientEvent.Event, observe);
  mx.prependListener(MatrixEventEvent.Replaced, observe);
  return () => {
    stopTargets();
    mx.removeListener(RoomEvent.Receipt, onReceipt);
    mx.removeListener(ClientEvent.Event, observe);
    mx.removeListener(MatrixEventEvent.Replaced, observe);
  };
};

// Index active receipts by target ID so ordinary event hydration touches only matching receipts.
type NamedEvents = {
  seen: Map<string, SeenReceipt>;
  asked: Map<string, Set<SeenReceipt>>;
  held: Set<string>;
  version: number;
};
const namedEvents = new WeakMap<Room, NamedEvents>();

/** Invalidates cached boundaries when hydration or a reset changes named events. */
export const receiptEventsVersion = (room: Room): number => namedEvents.get(room)?.version ?? 0;

const proofHydrated = new WeakMap<MatrixClient, Set<(roomId: string) => void>>();

/** Hydration can change a read boundary without a new sync or receipt. */
export const onReceiptProofHydrated = (mx: MatrixClient, notify: (roomId: string) => void) => {
  const listeners = proofHydrated.get(mx) ?? new Set<(roomId: string) => void>();
  proofHydrated.set(mx, listeners);
  listeners.add(notify);
  const unsubscribe = () => {
    listeners.delete(notify);
  };
  const unbindClose = onClientClose(mx, unsubscribe);
  return () => {
    unbindClose();
    unsubscribe();
  };
};

/** Capture evidence brought by timeline events or local cache hydration, never by reads. */
export const captureReceiptTargets = (room: Room, event: MatrixEvent) => {
  const kept = namedEvents.get(room);
  if (!kept?.asked.size || isClientClosed(room.client)) return;
  const targets = [...receiptTargetEvents(room.roomId, event)];
  const evidence: Parameters<typeof rememberThreadReceiptTargets>[2] = [];
  for (const target of targets) {
    if (typeof target.event_id !== 'string') continue;
    for (const { threadId } of kept.asked.get(target.event_id) ?? []) {
      if (!threadId.startsWith('$')) continue;
      const find = threadTargetLookup(
        room.getThread(threadId),
        (id) =>
          targets.find((candidate) => candidate.event_id === id) ??
          confirmedReceiptTarget(room.findEventById(id))
      );
      evidence.push({ threadId, raw: target, find });
    }
  }
  if (evidence.length) rememberThreadReceiptTargets(room.myUserId, room.roomId, evidence);
};

/** Whether the room looks events up in `timelineSet`: not in its lists of threads. */
const holdsEvents = (room: Room, timelineSet: EventTimelineSet): boolean =>
  !(room.threadsTimelineSets as readonly EventTimelineSet[]).includes(timelineSet);

const namedEventsOf = (room: Room): NamedEvents => {
  const known = namedEvents.get(room);
  if (known) return known;
  const kept: NamedEvents = { seen: new Map(), asked: new Map(), held: new Set(), version: 0 };
  namedEvents.set(room, kept);
  if (typeof room.prependListener !== 'function') return kept;
  const countNamed = (eventId: string | undefined) => {
    if (!eventId || !kept.asked.has(eventId)) return;
    kept.version += 1;
    const event = room.findEventById(eventId);
    if (event) kept.held.add(eventId);
    else kept.held.delete(eventId);
    return event;
  };
  room.prependListener(RoomEvent.Timeline, (event, _room, _toStart, _removed, data) => {
    captureReceiptTargets(room, event);
    if (holdsEvents(room, data.timeline.getTimelineSet())) countNamed(event.getId());
  });
  room.prependListener(RoomEvent.LocalEchoUpdated, (event) => {
    captureReceiptTargets(room, event);
    countNamed(event.getId());
  });
  room.prependListener(RoomEvent.KnownEventsChanged, (_room, eventIds) => {
    for (const eventId of eventIds) {
      const event = countNamed(eventId);
      if (event) captureReceiptTargets(room, event);
    }
  });
  room.prependListener(RoomEvent.TimelineReset, () => {
    const lost = [...kept.held].filter((eventId) => !room.findEventById(eventId));
    if (lost.length === 0) return;
    lost.forEach((eventId) => kept.held.delete(eventId));
    kept.version += 1;
  });
  room.prependListener(ThreadEvent.Delete, () => {
    kept.version += 1;
  });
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

const savedRoomReceiptTargetTs = (room: Room, eventId: string, userId?: string) =>
  savedReceiptEventTs.get(room)?.get(eventId) ??
  (userId ? getRoomReceiptTargetTs(userId, room.roomId, eventId) : undefined);

/** Main and unthreaded receipts retain their time fallback when the target is unknown. */
export const receiptReadTs = (
  room: Room,
  context: Room | Thread,
  eventId: string | undefined,
  takenTs: number,
  lookup?: RoomReceiptLookup,
  userId = room?.myUserId
): number => {
  if (!eventId) return takenTs;
  const named =
    (context === room ? undefined : context.findEventById?.(eventId)) ??
    findRoomReceiptEvent(room, eventId, lookup);
  return named?.getTs() ?? savedRoomReceiptTargetTs(room, eventId, userId) ?? takenTs;
};

const maxOf = (...values: Array<number | undefined>): number | undefined => {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length > 0 ? Math.max(...known) : undefined;
};

const seenReceipts = (room: Room, userId: string, threadId: string): SeenReceipt[] => {
  const seen = namedEvents.get(room)?.seen;
  const receipts: SeenReceipt[] = [];
  for (const type of readTypes) {
    const receipt = seen?.get(seenReceiptKey(userId, type, threadId));
    if (receipt) receipts.push(receipt);
  }
  return receipts;
};

const unthreadedReceipts = (room: Room, userId: string) => {
  const receipts: { eventId: string | undefined; ts: number }[] = seenReceipts(room, userId, '');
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
      receiptReadTs(room, context, eventId, ts, lookup, userId)
    )
  );

/** Main-timeline and unthreaded receipts only. */
export const contextReceiptReadTs = (room: Room, userId: string, lookup?: RoomReceiptLookup) =>
  maxOf(
    unthreadedReceiptReadTs(room, userId, room, lookup),
    ...seenReceipts(room, userId, MAIN_ROOM_TIMELINE).map(({ eventId, ts }) =>
      receiptReadTs(room, room, eventId, ts, lookup, userId)
    )
  );

/** Only the user's acknowledged receipts in this scope, not the SDK's local echoes. */
export const acknowledgedThreadReceiptEventIds = (room: Room, userId: string, threadId: string) =>
  new Set(seenReceipts(room, userId, threadId).map(({ eventId }) => eventId));

const scopedReceiptIds = (
  room: Room,
  userId: string,
  scope: string,
  context: Room | Thread | null | undefined,
  evidence: 'accepted' | 'display'
) => {
  const ids = acknowledgedThreadReceiptEventIds(room, userId, scope);
  for (const type of readTypes) {
    // An SDK synthetic receipt can mask the real receipt outside the loaded timeline.
    for (const realOnly of evidence === 'accepted' ? [true] : [false, true]) {
      const receipt = context?.getReadReceiptForUserId?.(userId, realOnly, type);
      if (receipt && (receipt.data?.thread_id ?? '') === scope) ids.add(receipt.eventId);
    }
  }
  return ids;
};

export const threadedReceiptEventIds = (
  room: Room,
  userId: string,
  threadId: string,
  thread?: Thread | null
) => scopedReceiptIds(room, userId, threadId, thread, 'display');

/** Accepted positions are either named server events or exact scoped POST acknowledgements. */
const acceptedReceiptPositions = (
  room: Room,
  userId: string,
  scope: string,
  context: Room | Thread | null,
  resolve: (id: string, scope: string) => number | undefined
) => {
  const missing = new Set<string>();
  const positions = new Map<string | undefined, number>();
  for (const key of ['', scope]) {
    for (const [, , id, ts] of scopedReceiptAcks(userId, room.roomId, key))
      positions.set(id, Math.max(ts, positions.get(id) ?? -Infinity));
    for (const id of scopedReceiptIds(room, userId, key, key ? context : room, 'accepted')) {
      if (positions.has(id)) continue;
      const ts = resolve(id, key);
      if (ts !== undefined) positions.set(id, ts);
      else missing.add(id);
    }
  }
  return { positions, unresolved: [...missing].some((id) => !positions.has(id)) };
};

export const acceptedMainReceiptState = (
  room: Room,
  userId: string,
  events: readonly MatrixEvent[]
) => {
  const { positions, unresolved } = acceptedReceiptPositions(
    room,
    userId,
    MAIN_ROOM_TIMELINE,
    room,
    (id) =>
      confirmedReceiptTarget(
        findRoomReceiptEvent(room, id) ?? events.find((event) => event.getId() === id)
      )?.origin_server_ts ?? savedRoomReceiptTargetTs(room, id, userId)
  );
  return { readUpToTs: maxOf(...positions.values()), unresolved };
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
    evidence = 'display',
  }: {
    thread?: Thread | null | undefined;
    lookup?: RoomReceiptLookup | undefined;
    knownEvents?: readonly (MatrixEvent | undefined)[];
    knownTargets?: ReadonlyMap<string, MatrixEvent> | undefined;
    evidence?: 'accepted' | 'display';
  } = {}
) => {
  const findHeld = (id: string) =>
    thread?.findEventById?.(id) ??
    findRoomReceiptEvent(room, id, lookup) ??
    knownEvents.find((event) => event?.getId() === id) ??
    knownTargets?.get(id);
  const roomId = room?.roomId ?? thread?.roomId;
  const find = threadTargetLookup(thread, (id) => confirmedReceiptTarget(findHeld(id)));
  const threadedTs = (id: string) => {
    const raw = find(id);
    const owner = receiptTargetThreadId(roomId, raw, find);
    const ts = owner === threadId ? raw?.origin_server_ts : undefined;
    return typeof ts === 'number' && Number.isFinite(ts)
      ? ts
      : owner === undefined && roomId
        ? getThreadReceiptTargetTs(userId, roomId, threadId, id)
        : undefined;
  };
  if (evidence === 'accepted') {
    const { positions, unresolved } = acceptedReceiptPositions(
      room,
      userId,
      threadId,
      thread,
      (id, scope) =>
        scope
          ? threadedTs(id)
          : (confirmedReceiptTarget(findHeld(id))?.origin_server_ts ??
            savedRoomReceiptTargetTs(room, id, userId))
    );
    return { readPositions: positions, readUpToTs: maxOf(...positions.values()), unresolved };
  }
  const readPositions = new Map<string | undefined, number>();
  const advance = (id: string | undefined, ts: number) =>
    readPositions.set(id, Math.max(readPositions.get(id) ?? -Infinity, ts));
  for (const { eventId, ts } of unthreadedReceipts(room, userId)) {
    const resolved = eventId
      ? (findHeld(eventId)?.getTs() ?? savedRoomReceiptTargetTs(room, eventId, userId))
      : undefined;
    advance(eventId, resolved ?? ts);
  }
  for (const id of threadedReceiptEventIds(room, userId, threadId, thread)) {
    const ts = threadedTs(id);
    if (ts !== undefined) advance(id, ts);
  }
  return { readPositions, readUpToTs: maxOf(...readPositions.values()), unresolved: false };
};

export type ThreadReceiptState = Pick<
  ReturnType<typeof exactThreadReceiptState>,
  'readPositions' | 'readUpToTs'
>;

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
