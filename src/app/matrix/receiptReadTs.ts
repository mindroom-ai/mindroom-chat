import {
  ClientEvent,
  RoomEvent,
  ThreadEvent,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { MAIN_ROOM_TIMELINE, ReceiptType } from 'matrix-js-sdk/lib/@types/read_receipts';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { isRecord } from '../lib/isRecord';
import {
  isSavedReceiptEvent,
  readSavedReceiptEventTs,
  rememberObservedReceiptTarget,
  receiptTargetEvents,
  receiptTargetThreadId,
  type ReceiptTarget,
} from './client/savedSyncReceipts';

// How far a receipt reads, by the server's rule since mindroom-tuwunel #140 (v1.9.4-mindroom.31):
// up to the event it names, so an older receipt leaves the events after its event unread. Before,
// a receipt read everything its context held when the server took it.

// The event each of the user's unthreaded receipts names, by the receipt the SDK keeps; the SDK
// keeps only when the server took an unthreaded receipt.
const unthreadedReceiptEvents = new WeakMap<object, string>();

// The user's newest receipt of each type in each context of a room: unthreaded (''), the main
// timeline (`main`) or a thread (its root). The server keeps one receipt per context and type and
// only moves it forward, so the newest one taken in a context reads furthest there. The SDK keeps
// one receipt per type for unthreaded and `main` receipts together, and one unthreaded receipt of
// either type, the newest taken: a stale device's older receipt, taken later, replaced a newer one.
type SeenReceipt = { eventId: string; ts: number };
const seenReceipts = new WeakMap<Room, Map<string, SeenReceipt>>();
// Saved target-event timestamps (`origin_server_ts`) preserved across timeline trimming/pruning.
const savedReceiptEventTs = new WeakMap<Room, Map<string, ReceiptTarget>>();
const targetsOf = (room: Room) => {
  let targets = savedReceiptEventTs.get(room);
  if (!targets) savedReceiptEventTs.set(room, (targets = new Map()));
  return targets;
};
const seenReceiptKey = (userId: string, type: string, threadId: string) =>
  `${userId}\n${type}\n${threadId}`;

const rememberReceipts = (receiptEvent: MatrixEvent, room: Room, userId: string | null): void => {
  if (!userId) return;
  Object.entries(receiptEvent.getContent()).forEach(([eventId, byType]) => {
    if (!isRecord(byType)) return;
    Object.entries(byType).forEach(([type, byUser]) => {
      const receipt = isRecord(byUser) ? byUser[userId] : undefined;
      if (!isRecord(receipt)) return;
      if (receipt.thread_id === undefined) unthreadedReceiptEvents.set(receipt, eventId);
      const threadId = typeof receipt.thread_id === 'string' ? receipt.thread_id : '';
      const savedTs = isSavedReceiptEvent(receiptEvent.event) && readSavedReceiptEventTs(receipt);
      if (typeof savedTs === 'number') {
        const targets = targetsOf(room);
        if (threadId && threadId !== MAIN_ROOM_TIMELINE)
          targets.set(eventId, { ts: savedTs, threadId });
        else if (!targets.has(eventId)) targets.set(eventId, { ts: savedTs });
      }
      const ts = typeof receipt.ts === 'number' ? receipt.ts : 0;
      let seen = seenReceipts.get(room);
      if (!seen) {
        seen = new Map();
        seenReceipts.set(room, seen);
      }
      const key = seenReceiptKey(userId, type, threadId);
      if ((seen.get(key)?.ts ?? -Infinity) <= ts) seen.set(key, { eventId, ts });
    });
  });
};

/**
 * Remembers the user's receipts in each context and the event each names, for
 * `unthreadedReceiptReadTs` and `contextReceiptReadTs`. The listener goes first, so the views that
 * update on a receipt find its event.
 */
export const keepUnthreadedReceiptEvents = (mx: MatrixClient): (() => void) => {
  const onReceipt = (event: MatrixEvent, room: Room) =>
    rememberReceipts(event, room, mx.getUserId());
  const observe = (event: MatrixEvent) => {
    const room = mx.getRoom(event.getRoomId());
    if (!room || event.status || (!event.getRelation() && !event.getUnsigned()['m.relations']))
      return;
    const candidates = new Map(receiptTargetEvents(event.event));
    for (const [id, raw] of candidates) {
      const ts = raw.origin_server_ts;
      const owner = receiptTargetThreadId(
        raw,
        (parent) => candidates.get(parent) ?? room.findEventById(parent)?.event
      );
      if (owner && typeof ts === 'number') rememberReceiptTargetTs(room, id, ts, owner);
    }
  };
  mx.prependListener(RoomEvent.Receipt, onReceipt);
  mx.on(ClientEvent.Event, observe);
  mx.on(RoomEvent.Timeline, observe);
  return () => {
    mx.removeListener(RoomEvent.Receipt, onReceipt);
    mx.removeListener(ClientEvent.Event, observe);
    mx.removeListener(RoomEvent.Timeline, observe);
  };
};

// The events a room was asked for because a receipt names them, those of them it held when last
// asked or heard of, and a count of what may have moved how far such a receipt reads.
type NamedEvents = { asked: Map<string, string | undefined>; held: Set<string>; version: number };
const namedEvents = new WeakMap<Room, NamedEvents>();

/**
 * A count of the changes in the events `room` holds that may move how far a receipt reads: a
 * named event the room starts or stops holding, a local echo of one that moves on (it gets its ID, or the
 * server's time replaces the device's), a timeline that starts over and takes a named event with
 * it, and a thread that goes. A timeline that starts over and keeps its events for lookups (each
 * does after a sync with a gap), or that held no named event (a thread whose first page replaces
 * what it showed), counts nothing. For caches of how far receipts read. An event no
 * receipt was read for counts nothing: the redaction of a reaction takes it out of its thread.
 */
export const receiptEventsVersion = (room: Room): number => namedEvents.get(room)?.version ?? 0;

type TargetListener = (roomId: string, threadId?: string) => void;
const targetListeners = new Set<TargetListener>();

export const onReceiptTargetTsChange = (listener: TargetListener): (() => void) => {
  targetListeners.add(listener);
  return () => {
    targetListeners.delete(listener);
  };
};

/** Record an accepted event's timestamp, not a receipt or the time it was taken. */
export const rememberReceiptTargetTs = (
  room: Room,
  eventId: string,
  ts: number,
  threadId?: string
): void => {
  if (!eventId.startsWith('$') || !Number.isFinite(ts)) return;
  const targets = targetsOf(room);
  const previous = targets.get(eventId);
  threadId ??= previous?.threadId;
  if (previous?.ts === ts && previous.threadId === threadId) return;
  const target = { ts, ...(threadId && { threadId }) };
  targets.set(eventId, target);
  if (room.client) rememberObservedReceiptTarget(room.client, room.roomId, eventId, target);
  const kept = namedEvents.get(room);
  if (!kept?.asked.has(eventId)) {
    // Only retain a small event-first window besides the targets readers already asked for.
    if (targets.size > 512) {
      for (const id of targets.keys())
        if (!kept?.asked.has(id) && id !== eventId) {
          targets.delete(id);
          break;
        }
    }
    return;
  }
  kept.version += 1;
  targetListeners.forEach((listener) => listener(room.roomId, kept.asked.get(eventId)));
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
    // Also one a timeline dropped: the next lookup corrects it, or the next timeline to start
    // over, which then counts once more.
    kept.held.add(eventId);
  };
  room.prependListener(RoomEvent.Timeline, (event, _room, _toStart, _removed, data) => {
    // A reply moves its thread's root in the lists of threads, which hold no event for lookups.
    if (holdsEvents(room, data.timeline.getTimelineSet())) countNamed(event);
  });
  room.prependListener(RoomEvent.LocalEchoUpdated, countNamed);
  room.prependListener(RoomEvent.KnownEventsChanged, (_room, eventIds) => {
    for (const eventId of eventIds) {
      if (!kept.asked.has(eventId)) continue;
      kept.version += 1;
      if (room.findEventById(eventId)) kept.held.add(eventId);
      else kept.held.delete(eventId);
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
  if (!lookup || lookup.room !== room) return room.findEventById?.(eventId);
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

const findReceiptEvent = (
  room: Room,
  context: Room | Thread,
  eventId: string,
  lookup?: RoomReceiptLookup
) =>
  (context === room ? undefined : context.findEventById?.(eventId)) ??
  (room && findRoomReceiptEvent(room, eventId, lookup));

const trackTarget = (
  room: Room,
  eventId: string,
  held: MatrixEvent | null | undefined,
  threadId?: string
) => {
  const kept = room && namedEventsOf(room);
  if (!kept) return;
  if (!kept.asked.has(eventId)) kept.asked.set(eventId, threadId);
  else if (kept.asked.get(eventId) !== threadId) kept.asked.set(eventId, undefined);
  if (held) kept.held.add(eventId);
  else kept.held.delete(eventId);
};

/** The timestamp of the named event, never the timestamp of the receipt. */
export const receiptTargetTs = (
  room: Room,
  context: Room | Thread,
  eventId: string | undefined,
  lookup?: RoomReceiptLookup,
  detached?: MatrixEvent
): number | undefined => {
  if (!eventId) return undefined;
  const event = findReceiptEvent(room, context, eventId, lookup);
  trackTarget(room, eventId, event);
  return (
    event?.getTs() ??
    savedReceiptEventTs.get(room)?.get(eventId)?.ts ??
    (detached?.getId() === eventId ? detached.getTs() : undefined)
  );
};

/** Main and unthreaded receipts retain their fallback when the named event is unknown. */
export const receiptReadTs = (
  room: Room,
  context: Room | Thread,
  eventId: string | undefined,
  takenTs: number,
  lookup?: RoomReceiptLookup,
  detached?: MatrixEvent
): number => receiptTargetTs(room, context, eventId, lookup, detached) ?? takenTs;

export const threadedReceiptEventIds = (
  room: Room,
  userId: string,
  threadId: string,
  thread?: Thread
): Set<string> => {
  const ids = new Set<string>();
  for (const type of [ReceiptType.Read, ReceiptType.ReadPrivate]) {
    const seen = room && seenReceipts.get(room)?.get(seenReceiptKey(userId, type, threadId));
    if (seen) ids.add(seen.eventId);
    // A retained local echo can mask a newer server receipt outside the timeline.
    for (const realOnly of [false, true]) {
      const receipt = thread?.getReadReceiptForUserId?.(userId, realOnly, type);
      if (receipt?.data.thread_id === threadId) ids.add(receipt.eventId);
    }
  }
  return ids;
};

const maxOf = (...values: Array<number | undefined>): number | undefined => {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length > 0 ? Math.max(...known) : undefined;
};

/** How far the user's remembered receipts in `threadId` (public or private) read `context`. */
const seenReceiptReadTs = (
  room: Room,
  userId: string,
  context: Room | Thread,
  threadId: string,
  lookup?: RoomReceiptLookup,
  detached?: MatrixEvent
): number | undefined => {
  const seen = room ? seenReceipts.get(room) : undefined;
  return maxOf(
    ...[ReceiptType.Read, ReceiptType.ReadPrivate].map((type) => {
      const receipt = seen?.get(seenReceiptKey(userId, type, threadId));
      return receipt && receiptReadTs(room, context, receipt.eventId, receipt.ts, lookup, detached);
    })
  );
};

/**
 * How far the user's unthreaded receipts, public or private, read `context` (`receiptReadTs`);
 * they read every context of the room. Undefined when the user has none.
 */
export const unthreadedReceiptReadTs = (
  room: Room,
  userId: string,
  context: Room | Thread = room,
  lookup?: RoomReceiptLookup,
  detached?: MatrixEvent
): number | undefined => {
  const receipt = room?.getLastUnthreadedReceiptFor?.(userId);
  const eventId = receipt && unthreadedReceiptEvents.get(receipt);
  return maxOf(
    receipt && receiptReadTs(room, context, eventId, receipt.ts, lookup, detached),
    seenReceiptReadTs(room, userId, context, '', lookup, detached)
  );
};

/**
 * How far the user's receipts read `context` (the room's main timeline, or a thread): the newest of
 * their unthreaded receipts and their receipts in the context itself, public or private, each up to
 * the event it names. An older receipt never moves a newer one back, as on the server, where
 * counts only decrease. Undefined when the user has none of them.
 * A checkpoint may know the thread ID and detached preview before the SDK holds either.
 */
export const contextReceiptReadTs = (
  room: Room,
  userId: string,
  context: Room | Thread = room,
  lookup?: RoomReceiptLookup,
  threadId = context === room ? MAIN_ROOM_TIMELINE : (context as Thread).id,
  detached?: MatrixEvent
): number | undefined =>
  maxOf(
    unthreadedReceiptReadTs(room, userId, context, lookup, detached),
    seenReceiptReadTs(room, userId, context, threadId, lookup, detached)
  );

/** Thread-specific evidence is never inferred from when a receipt was taken. */
export const exactThreadReceiptState = (
  room: Room,
  userId: string,
  threadId: string,
  {
    thread,
    lookup,
    knownEvents = [],
    knownTarget,
    knownTimestamps,
    loadedReadId,
    unthreadedTs,
  }: {
    thread?: Thread | null | undefined;
    lookup?: RoomReceiptLookup | undefined;
    knownEvents?: readonly (MatrixEvent | undefined)[];
    knownTarget?: (id: string) => MatrixEvent | undefined;
    knownTimestamps?: ReadonlyMap<string, number>;
    loadedReadId?: string | null;
    unthreadedTs?: number | undefined;
  } = {}
) => {
  const context = thread ?? room;
  const ids = threadedReceiptEventIds(room, userId, threadId, thread ?? undefined);
  const readEventIds = new Set<string>();
  const missingTargets = new Set<string>();
  let readUpToTs =
    unthreadedTs ?? unthreadedReceiptReadTs(room, userId, context, lookup, knownEvents[0]);
  for (const id of new Set(loadedReadId ? [loadedReadId, ...ids] : ids)) {
    const known = knownEvents.find((event) => event?.getId() === id);
    const held = known ?? findReceiptEvent(room, context, id, lookup);
    const target = knownTarget?.(id);
    const saved = savedReceiptEventTs.get(room)?.get(id);
    const owner =
      held?.threadRootId ??
      (held &&
        receiptTargetThreadId(
          held.event,
          (parent) =>
            (
              knownEvents.find((event) => event?.getId() === parent) ??
              findReceiptEvent(room, context, parent, lookup)
            )?.event
        ));
    if (
      id !== loadedReadId &&
      (id === threadId ||
        (owner && owner !== threadId) ||
        (!owner && saved?.threadId && saved.threadId !== threadId))
    )
      continue;
    const ts =
      target?.getTs() ??
      (id === loadedReadId || owner === threadId ? held?.getTs() : undefined) ??
      (saved?.threadId === threadId ? saved.ts : undefined) ??
      knownTimestamps?.get(id);
    if (!target) trackTarget(room, id, held, threadId);
    if (ts !== undefined && Number.isFinite(ts)) {
      readEventIds.add(id);
      readUpToTs = Math.max(readUpToTs ?? -Infinity, ts);
    } else if (ids.has(id)) missingTargets.add(id);
  }
  return { readEventIds, readUpToTs, missingTargets };
};
