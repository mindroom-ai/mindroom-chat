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
import { isClientClosed, isClientDeactivated, onClientClose } from './client/closeClient';
import { readSavedReceiptEventTs } from './client/savedSyncReceipts';
import { findReceiptKnownEvent, isDisplayOnlyKnownEvent } from './scopedKnownEvent';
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
export const readTypes = [ReceiptType.Read, ReceiptType.ReadPrivate];
const savedReceiptEventTs = new WeakMap<Room, Map<string, number>>();
const seenReceiptKey = (userId: string, type: string, threadId: string) =>
  `${userId}\n${type}\n${threadId}`;

export function* ownReceipts(receiptEvent: MatrixEvent, userId: string) {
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
  let replacedMainGuess = -Infinity;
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
    const held = findReceiptKnownEvent(room, eventId);
    if (
      threadId === MAIN_ROOM_TIMELINE &&
      previous &&
      previous.eventId !== eventId &&
      previous.ts > (held?.getTs() ?? savedRoomReceiptTargetTs(room, eventId, userId) ?? ts) &&
      provenRoomReceiptTs(room, userId, previous.eventId) === -Infinity
    ) {
      replacedMainGuess = Math.max(replacedMainGuess, previous.ts);
    }
    if (threadId.startsWith('$')) {
      const thread = room.getThread?.(threadId);
      const find = threadTargetLookup(thread, (id) =>
        confirmedReceiptTarget(
          thread?.findEventById?.(id) ?? (id === eventId ? held : findReceiptKnownEvent(room, id))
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
  if (replacedMainGuess > -Infinity) notifyMainReceiptTarget(room, -Infinity, replacedMainGuess);
};

/** Capture before receipt and hydration listeners update their views. */
export const keepUnthreadedReceiptEvents = (mx: MatrixClient): (() => void) => {
  const userId = mx.getUserId();
  if (!userId || isClientClosed(mx)) return () => undefined;
  const onReceipt = (event: MatrixEvent, room: Room, synthetic?: boolean) => {
    if (!isClientClosed(mx) && mx.getUserId() === userId)
      rememberReceipts(event, room, userId, synthetic === true);
  };
  const observe = (event: MatrixEvent) => {
    const room = mx.getRoom(event.getRoomId());
    if (room) captureReceiptTargets(room, event);
  };
  const stopTargets = onThreadReceiptTargetsChange(userId, (roomId) => {
    const room = mx.getRoom(roomId);
    if (room) readBoundaryChanged(mx, room);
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

export const seenReceipt = (room: Room, userId: string, type: ReceiptType, threadId: string) =>
  namedEvents.get(room)?.seen.get(seenReceiptKey(userId, type, threadId));

/** Invalidates cached boundaries when hydration or a reset changes named events. */
export const receiptEventsVersion = (room: Room): number => namedEvents.get(room)?.version ?? 0;

const subscribeClient = <T>(
  byClient: WeakMap<MatrixClient, Set<T>>,
  mx: MatrixClient,
  notify: T
) => {
  const listeners = byClient.get(mx) ?? new Set<T>();
  byClient.set(mx, listeners);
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

type MainTargetListener = (room: Room, targetTs: number, previousGuessTs: number) => void;
const mainTargetListeners = new WeakMap<MatrixClient, Set<MainTargetListener>>();

/** Only newly held targets and corrections of an unresolved main receipt's time estimate. */
export const onMainReceiptTargetChanged = (mx: MatrixClient, notify: MainTargetListener) =>
  subscribeClient(mainTargetListeners, mx, notify);

const notifyMainReceiptTarget = (room: Room, targetTs: number, previousGuessTs: number) => {
  const mx = room.client;
  const listeners = mainTargetListeners.get(mx);
  if (
    !listeners?.size ||
    isClientDeactivated(mx) ||
    mx.getUserId() !== room.myUserId ||
    mx.getRoom(room.roomId) !== room
  )
    return;
  listeners.forEach((notify) => notify(room, targetTs, previousGuessTs));
};

const proofHydrated = new WeakMap<MatrixClient, Set<(roomId: string) => void>>();

/** Hydration can change a read boundary without a new sync or receipt. */
export const onReceiptProofHydrated = (mx: MatrixClient, notify: (roomId: string) => void) =>
  subscribeClient(proofHydrated, mx, notify);

const readBoundaryChanged = (mx: MatrixClient, room: Room) => {
  namedEventsOf(room).version += 1;
  proofHydrated.get(mx)?.forEach((notify) => notify(room.roomId));
};

// The SDK keeps the local echo of a thread receipt even when its request fails.
const failedThreadReceipts = new WeakMap<Room, Set<string>>();

/** Stops a failed thread receipt's local echo from reading the thread, until it is sent again. */
export const setThreadReceiptFailed = (
  mx: MatrixClient,
  room: Room,
  eventId: string,
  failed: boolean
) => {
  const ids = failedThreadReceipts.get(room) ?? new Set<string>();
  if (ids.has(eventId) === failed) return;
  if (failed) ids.add(eventId);
  else ids.delete(eventId);
  failedThreadReceipts.set(room, ids);
  readBoundaryChanged(mx, room);
};

/** Capture evidence brought by timeline events or local cache hydration, never by reads. */
export const captureReceiptTargets = (room: Room, event: MatrixEvent) => {
  const kept = namedEvents.get(room);
  if (!kept?.asked.size || isClientClosed(room.client) || isDisplayOnlyKnownEvent(room, event))
    return;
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
          confirmedReceiptTarget(findReceiptKnownEvent(room, id))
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
  const countNamed = (eventId: string | undefined, removed = false) => {
    const receipts = eventId ? kept.asked.get(eventId) : undefined;
    if (!eventId || !receipts) return;
    kept.version += 1;
    const event = findReceiptKnownEvent(room, eventId);
    if (!event) kept.held.delete(eventId);
    else if (!kept.held.has(eventId)) {
      kept.held.add(eventId);
      if (!removed) {
        let guessTs = -Infinity;
        for (const receipt of receipts) {
          if (receipt.threadId === MAIN_ROOM_TIMELINE) guessTs = Math.max(guessTs, receipt.ts);
        }
        if (guessTs > -Infinity) notifyMainReceiptTarget(room, event.getTs(), guessTs);
      }
    }
    return event;
  };
  room.prependListener(RoomEvent.Timeline, (event, _room, _toStart, removed, data) => {
    captureReceiptTargets(room, event);
    if (holdsEvents(room, data.timeline.getTimelineSet())) countNamed(event.getId(), removed);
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
    const lost = [...kept.held].filter((eventId) => !findReceiptKnownEvent(room, eventId));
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
  if (!lookup || lookup.room !== room) return findReceiptKnownEvent(room, eventId);
  const { targets, stats } = lookup;
  const cached = targets.get(eventId);
  if (cached !== undefined) {
    if (stats) stats.receipt_cache_hits += 1;
    return cached;
  }
  const startedAt = stats ? performance.now() : 0;
  const event = findReceiptKnownEvent(room, eventId) ?? null;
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

/** The position the receipt names, or no boundary when it has not been learned. */
export const provenRoomReceiptTs = (room: Room, userId: string, eventId: string | undefined) =>
  receiptReadTs(room, room, eventId, -Infinity, undefined, userId);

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

export const unthreadedReceipts = (room: Room, userId: string) => {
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
  lookup?: RoomReceiptLookup,
  includeUnresolved = true
): number | undefined =>
  maxOf(
    ...unthreadedReceipts(room, userId).map(({ eventId, ts }) =>
      receiptReadTs(room, context, eventId, includeUnresolved ? ts : -Infinity, lookup, userId)
    )
  );

/** Main-timeline and unthreaded receipts only. */
export const contextReceiptReadTs = (
  room: Room,
  userId: string,
  lookup?: RoomReceiptLookup,
  includeUnresolved = true
) =>
  maxOf(
    unthreadedReceiptReadTs(room, userId, room, lookup, includeUnresolved),
    ...seenReceipts(room, userId, MAIN_ROOM_TIMELINE).map(({ eventId, ts }) =>
      receiptReadTs(room, room, eventId, includeUnresolved ? ts : -Infinity, lookup, userId)
    )
  );

/** Only the user's acknowledged receipts in this scope, not the SDK's local echoes. */
export const acknowledgedThreadReceiptEventIds = (room: Room, userId: string, threadId: string) =>
  new Set(seenReceipts(room, userId, threadId).map(({ eventId }) => eventId));

export const threadedReceiptEventIds = (
  room: Room,
  userId: string,
  threadId: string,
  thread?: Thread | null
) => {
  const ids = acknowledgedThreadReceiptEventIds(room, userId, threadId);
  for (const type of readTypes) {
    // An SDK synthetic receipt can mask the real receipt outside the loaded timeline.
    for (const realOnly of [false, true]) {
      const receipt = thread?.getReadReceiptForUserId?.(userId, realOnly, type);
      if (receipt && !realOnly && failedThreadReceipts.get(room)?.has(receipt.eventId)) continue;
      if (receipt && receipt.data?.thread_id === threadId) ids.add(receipt.eventId);
    }
  }
  return ids;
};

export type CapturedThreadReceipts = {
  unthreaded: Readonly<ReturnType<typeof unthreadedReceipts>>;
  threaded: readonly string[];
  readPositions?: ReadonlyMap<string | undefined, number>;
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
    includeUnresolvedUnthreaded = true,
    acknowledgedOnly = false,
    captured,
  }: {
    thread?: Thread | null | undefined;
    lookup?: RoomReceiptLookup | undefined;
    knownEvents?: readonly (MatrixEvent | undefined)[];
    knownTargets?: ReadonlyMap<string, MatrixEvent> | undefined;
    /** Display can estimate with receipt time; sending must use actual event positions. */
    includeUnresolvedUnthreaded?: boolean;
    /** Leave out local echoes, whose request can still fail. */
    acknowledgedOnly?: boolean;
    /** Resolve only these opening targets without sampling any current receipts. */
    captured?: CapturedThreadReceipts;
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
  const unthreaded =
    captured?.unthreaded ??
    (acknowledgedOnly ? seenReceipts(room, userId, '') : unthreadedReceipts(room, userId));
  for (const { eventId, ts } of unthreaded) {
    const resolved =
      captured?.readPositions?.get(eventId) ??
      (eventId
        ? (findHeld(eventId)?.getTs() ?? savedRoomReceiptTargetTs(room, eventId, userId))
        : undefined);
    if (resolved !== undefined) advance(eventId, resolved);
    else if (includeUnresolvedUnthreaded) advance(eventId, ts);
  }
  const roomId = room?.roomId ?? thread?.roomId;
  const find = threadTargetLookup(
    thread,
    (id) => confirmedReceiptTarget(findHeld(id)),
    captured && roomId ? { roomId, events: knownEvents } : undefined
  );
  const threaded =
    captured?.threaded ??
    (acknowledgedOnly
      ? acknowledgedThreadReceiptEventIds(room, userId, threadId)
      : threadedReceiptEventIds(room, userId, threadId, thread));
  for (const id of threaded) {
    const capturedTs = captured?.readPositions?.get(id);
    if (capturedTs !== undefined) {
      advance(id, capturedTs);
      continue;
    }
    const raw = find(id);
    const owner = receiptTargetThreadId(roomId, raw, find);
    const ts =
      owner === threadId
        ? raw?.origin_server_ts
        : owner === undefined && roomId
          ? getThreadReceiptTargetTs(userId, roomId, threadId, id)
          : undefined;
    if (typeof ts === 'number' && Number.isFinite(ts)) advance(id, ts);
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
