import { ReceiptType, type MatrixClient, type Room } from 'matrix-js-sdk';
import { ReceiptAccumulator } from 'matrix-js-sdk/lib/receipt-accumulator';
import { SyncAccumulator, type IMinimalEvent } from 'matrix-js-sdk/lib/sync-accumulator';
import { isRecord } from '../../lib/isRecord';

// The SDK's sync store keeps each user's newest receipts per room and saves them as one
// `m.receipt` event, which a reload replays. It kept one unthreaded receipt per user and one per
// user and thread, whatever their type, so a private receipt the server sent again (it repeats all
// of them when one changes) replaced a newer public one. And the event holds one receipt per
// user, type and event, so a thread receipt on the event that an unthreaded receipt also names
// replaced the unthreaded one. After a reload the threads that receipt read came back unread,
// while the server counted them read.
//
// This keeps a user's receipts apart by type and by thread, as the server does, gives the
// unthreaded receipt the place when two name the same event (it reads all a thread receipt on that
// event reads, and more), and stamps each receipt with its target's `origin_server_ts` before
// timeline pruning or trimming drops that event from the saved sync.

/** Local-only target-event `origin_server_ts` persisted on saved receipts in `web-sync-store`. */
export const SAVED_RECEIPT_EVENT_TS_KEY = 'io.mindroom.saved_event_ts';

export const readSavedReceiptEventTs = (receipt: unknown): number | undefined => {
  const ts = isRecord(receipt) ? receipt[SAVED_RECEIPT_EVENT_TS_KEY] : undefined;
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : undefined;
};

type ReceiptEntry = { eventId: string; data: Record<string, unknown> };
type SavedReceipt = ReceiptEntry & { type: string; userId: string };
type SavedTimestamps = Map<string, { ts: number; refs: number }>;
type SavedReceipts = { receipts: Map<string, SavedReceipt>; timestamps: SavedTimestamps };

const RECEIPT_TYPES = new Set<string>([ReceiptType.Read, ReceiptType.ReadPrivate]);
const savedReceipts = new WeakMap<ReceiptAccumulator, SavedReceipts>();
let trustingSavedEventTs = false;

export type ReceiptTarget = { ts: number; threadId?: string | undefined };
const savedRoom = (sync: SyncAccumulator, roomId: string) =>
  (
    sync as unknown as {
      joinRooms?: Record<string, { _timeline?: unknown[]; _receipts?: unknown }>;
    }
  ).joinRooms?.[roomId];
// An observation may precede its receipt, but speculative events cannot evict receipt evidence.
const savedTargetsByRoom = new WeakMap<Room, Map<string, ReceiptTarget>>();
const observedTargetsByRoom = new WeakMap<Room, Map<string, ReceiptTarget>>();

export const getReceiptTarget = (room: Room, id: string): ReceiptTarget | undefined =>
  savedTargetsByRoom.get(room)?.get(id) ?? observedTargetsByRoom.get(room)?.get(id);

export const rememberSavedReceiptTarget = (room: Room, id: string, target: ReceiptTarget) => {
  const targets = savedTargetsByRoom.get(room) ?? new Map<string, ReceiptTarget>();
  savedTargetsByRoom.set(room, targets);
  targets.set(id, target);
  observedTargetsByRoom.get(room)?.delete(id);
};

export const rememberObservedReceiptTarget = (
  room: Room,
  id: string,
  target: ReceiptTarget,
  pin = false
): boolean => {
  const saved = savedTargetsByRoom.get(room)?.get(id);
  if (saved || pin) {
    if (saved && (saved.threadId !== undefined || saved.ts !== target.ts)) return false;
    rememberSavedReceiptTarget(room, id, target);
  } else {
    const targets = observedTargetsByRoom.get(room) ?? new Map<string, ReceiptTarget>();
    observedTargetsByRoom.set(room, targets);
    targets.set(id, target);
    if (targets.size > 512) targets.delete(targets.keys().next().value!);
  }
  return true;
};
const observingClients = new WeakMap<SyncAccumulator, MatrixClient>();
const accumulatorOf = (mx: MatrixClient | undefined) =>
  (mx?.store as { backend?: { syncAccumulator?: SyncAccumulator } } | undefined)?.backend
    ?.syncAccumulator;

const threadOf = (data: Record<string, unknown>): string | undefined =>
  typeof data.thread_id === 'string' ? data.thread_id : undefined;

const timestampKey = (eventId: string, threadId: string | undefined) =>
  JSON.stringify([threadId ?? '', eventId]);

const indexTimestamp = (timestamps: SavedTimestamps, entry: ReceiptEntry, ts: number) => {
  const key = timestampKey(entry.eventId, threadOf(entry.data));
  const known = timestamps.get(key);
  if (known) known.refs += 1;
  else timestamps.set(key, { ts, refs: 1 });
};

const stamp = (
  entry: ReceiptEntry,
  { ts, threadId }: ReceiptTarget,
  timestamps: SavedTimestamps | undefined
): boolean => {
  const scope = entry.data.thread_id;
  if (
    (scope && scope !== 'main' && scope !== threadId) ||
    readSavedReceiptEventTs(entry.data) !== undefined
  )
    return false;
  entry.data = { ...entry.data, [SAVED_RECEIPT_EVENT_TS_KEY]: ts };
  if (timestamps) indexTimestamp(timestamps, entry, ts);
  return true;
};

const stampListeners = new Set<(mx: MatrixClient, fromSyncBatch: boolean) => void>();
export const onSavedReceiptTargetStamped = (
  mx: MatrixClient,
  listener: (fromSyncBatch: boolean) => void
) => {
  const sync = accumulatorOf(mx);
  if (sync) observingClients.set(sync, mx);
  const notify = (client: MatrixClient, fromSyncBatch: boolean) => {
    if (client === mx) listener(fromSyncBatch);
  };
  stampListeners.add(notify);
  return () => {
    stampListeners.delete(notify);
  };
};

export const stampAccumulatedReceiptTarget = (room: Room, id: string, target: ReceiptTarget) => {
  const { client, roomId } = room;
  const sync = accumulatorOf(client);
  if (!sync) return;
  observingClients.set(sync, client);
  const accumulator = savedRoom(sync, roomId)?._receipts;
  if (!(accumulator instanceof ReceiptAccumulator)) return;
  const { receipts, timestamps } = receiptsOf(accumulator);
  const ownUserId = client.getUserId();
  let ownStamped = false;
  for (const entry of receipts.values()) {
    if (entry.eventId !== id || !stamp(entry, target, timestamps)) continue;
    rememberSavedReceiptTarget(room, id, target);
    ownStamped ||= entry.userId === ownUserId;
  }
  if (ownStamped) stampListeners.forEach((listener) => listener(client, false));
};

const relationOf = (event: Record<string, unknown>) => {
  const relation = isRecord(event.content) && event.content['m.relates_to'];
  return isRecord(relation) && typeof relation.event_id === 'string'
    ? { type: relation.rel_type, id: relation.event_id }
    : undefined;
};

export const isRedacted = (event: Record<string, unknown>): boolean =>
  isRecord(event.unsigned) && isRecord(event.unsigned.redacted_because);

/** Follow wire relations to prove thread ownership, even for encrypted events. */
export const receiptTargetThreadId = (
  event: Record<string, unknown>,
  findParent: (id: string) => Record<string, unknown> | undefined
): string | undefined => {
  let seen: Set<unknown> | undefined;
  while (event.state_key === undefined) {
    const relation = relationOf(event);
    if (typeof relation?.type !== 'string' || !relation.type)
      return isRedacted(event) ? undefined : 'main';
    if (relation.id === event.event_id || seen?.has(relation.id)) return undefined;
    if (relation.type === 'm.thread') return relation.id;
    const parent = findParent(relation.id);
    if (!parent) return undefined;
    (seen ??= new Set([event.event_id])).add(relation.id);
    event = parent;
  }
  return 'main';
};

const bundlesOf = (event: Record<string, unknown>) => {
  const relations = isRecord(event.unsigned) && event.unsigned['m.relations'];
  return isRecord(relations) ? relations : undefined;
};

/** Index direct events first, then validated detached replies, titles and edits. */
export const receiptTargetEvents = (
  roomId: string | undefined,
  ...lists: (readonly unknown[] | undefined)[]
) => {
  const events = new Map<string, Record<string, unknown>>();
  const add = (raw: unknown, parent?: string, relType?: string) => {
    if (
      !isRecord(raw) ||
      typeof raw.event_id !== 'string' ||
      (typeof raw.room_id === 'string' && raw.room_id !== roomId)
    )
      return;
    if (relType) {
      const relation = relationOf(raw);
      if (relation?.type !== relType || relation.id !== parent) return;
    }
    if (!events.has(raw.event_id)) events.set(raw.event_id, raw);
    return raw.event_id;
  };
  for (const list of lists)
    for (const item of list ?? []) add(isRecord(item) && isRecord(item.event) ? item.event : item);
  for (const [id, root] of [...events]) {
    const bundles = bundlesOf(root);
    add(bundles?.['m.replace'], id, 'm.replace');
    const thread = bundles?.['m.thread'];
    if (!isRecord(thread)) continue;
    for (const preview of [
      thread.latest_event,
      thread['io.mindroom.latest_reply'],
      thread['io.mindroom.title'],
    ]) {
      const child = add(preview, id, 'm.thread');
      if (child && isRecord(preview)) add(bundlesOf(preview)?.['m.replace'], child, 'm.replace');
    }
  }
  return events;
};

// `RoomEvent.Receipt` is emitted before setSyncData sanitizes the network payload. Only events
// obtained from the local store, not arbitrary receipts with a saved key, can seed live reads.
const replayedReceipts = new WeakSet<object>();
export const trustSavedReceiptEvents = (events: readonly IMinimalEvent[]): void => {
  for (const event of events) if (event.type === 'm.receipt') replayedReceipts.add(event);
};
export const isSavedReceiptEvent = (event: object): boolean => replayedReceipts.has(event);

const receiptsOf = (accumulator: ReceiptAccumulator): SavedReceipts => {
  let saved = savedReceipts.get(accumulator);
  if (!saved) {
    saved = { receipts: new Map(), timestamps: new Map() };
    savedReceipts.set(accumulator, saved);
  }
  return saved;
};

const sanitizeReceiptData = (
  data: Record<string, unknown>,
  timestamps: SavedTimestamps,
  eventId: string,
  threadId: string | undefined
): Record<string, unknown> => {
  const clean =
    !trustingSavedEventTs && SAVED_RECEIPT_EVENT_TS_KEY in data
      ? Object.fromEntries(Object.entries(data).filter(([k]) => k !== SAVED_RECEIPT_EVENT_TS_KEY))
      : data;
  if (readSavedReceiptEventTs(clean) !== undefined) return clean;
  const known = timestamps.get(timestampKey(eventId, threadId));
  return known ? { ...clean, [SAVED_RECEIPT_EVENT_TS_KEY]: known.ts } : clean;
};

/** Stamps exact evidence before sync timeline events are pruned. */
export const preserveReceiptEventTimestamps = (
  accumulator: unknown,
  roomId: string,
  timeline?: readonly unknown[],
  previous?: readonly unknown[],
  liveRoom?: Room,
  ownUserId?: string | null
): boolean => {
  if (!(accumulator instanceof ReceiptAccumulator)) return false;
  const saved = savedReceipts.get(accumulator);
  const native = accumulator as unknown as {
    allUnthreaded?: () => Iterable<[string, ReceiptEntry]>;
    allThreaded?: () => Iterable<[string, ReceiptEntry]>;
  };
  const entries = saved
    ? [...saved.receipts.values()].map((entry) => [entry.userId, entry] as const)
    : [...(native.allUnthreaded?.() ?? []), ...(native.allThreaded?.() ?? [])];
  if (entries.every(([, entry]) => readSavedReceiptEventTs(entry.data) !== undefined)) return false;
  const events = receiptTargetEvents(roomId, timeline, previous);
  let stamped = false;
  for (const [userId, entry] of entries) {
    const own = ownUserId === undefined || ownUserId === userId;
    const event = events.get(entry.eventId);
    const ts = event?.origin_server_ts;
    if (
      event &&
      typeof ts === 'number' &&
      Number.isFinite(ts) &&
      stamp(
        entry,
        { ts, threadId: receiptTargetThreadId(event, (id) => events.get(id)) },
        saved?.timestamps
      )
    ) {
      stamped ||= own;
      continue;
    }
    if (!liveRoom) continue;
    const target = getReceiptTarget(liveRoom, entry.eventId);
    if (target && stamp(entry, target, saved?.timestamps)) {
      stamped ||= own;
      rememberSavedReceiptTarget(liveRoom, entry.eventId, target);
    }
  }
  return stamped;
};

function consumeEphemeralEvents(this: ReceiptAccumulator, events: IMinimalEvent[] | undefined) {
  const { receipts, timestamps } = receiptsOf(this);
  events?.forEach((event) => {
    if (event.type !== 'm.receipt' || !isRecord(event.content)) return;
    Object.entries(event.content).forEach(([eventId, byType]) => {
      if (!isRecord(byType)) return;
      Object.entries(byType).forEach(([type, byUser]) => {
        if (!RECEIPT_TYPES.has(type) || !isRecord(byUser)) return;
        Object.entries(byUser).forEach(([userId, data]) => {
          if (!isRecord(data)) return;
          const threadId = threadOf(data);
          const receipt = {
            eventId,
            type,
            userId,
            data: sanitizeReceiptData(data, timestamps, eventId, threadId),
          };
          // The server sends a user's receipts of one type and thread in order: the last wins.
          const key = JSON.stringify([threadId ?? '', type, userId]);
          const previous = receipts.get(key);
          if (previous && readSavedReceiptEventTs(previous.data) !== undefined) {
            const previousKey = timestampKey(previous.eventId, threadOf(previous.data));
            const known = timestamps.get(previousKey);
            if (known && --known.refs === 0) timestamps.delete(previousKey);
          }
          receipts.set(key, receipt);
          const ts = readSavedReceiptEventTs(receipt.data);
          if (ts !== undefined) indexTimestamp(timestamps, receipt, ts);
        });
      });
    });
  });
}

function buildAccumulatedReceiptEvent(
  this: ReceiptAccumulator,
  roomId: string
): IMinimalEvent | null {
  const receipts = [...receiptsOf(this).receipts.values()];
  if (receipts.length === 0) return null;
  const content: Record<string, Record<string, Record<string, unknown>>> = {};
  // Unthreaded receipts last, so they keep the place a thread receipt on their event wanted.
  const ordered = [
    ...receipts.filter((receipt) => threadOf(receipt.data) !== undefined),
    ...receipts.filter((receipt) => threadOf(receipt.data) === undefined),
  ];
  ordered.forEach(({ eventId, type, userId, data }) => {
    const byType = (content[eventId] ??= {});
    (byType[type] ??= {})[userId] = data;
  });
  return { type: 'm.receipt', room_id: roomId, content };
}

/**
 * Makes the SDK's sync store save every receipt a reload needs (see above). Call it before a sync
 * store starts, since starting replays the saved receipts; it changes the SDK's receipt store
 * once, for every client.
 */
export const keepEveryReceiptInSavedSync = (): void => {
  const accumulator = ReceiptAccumulator.prototype;
  if (accumulator.consumeEphemeralEvents === consumeEphemeralEvents) return;
  accumulator.consumeEphemeralEvents = consumeEphemeralEvents;
  accumulator.buildAccumulatedReceiptEvent = buildAccumulatedReceiptEvent;

  const syncProto = SyncAccumulator.prototype as unknown as {
    accumulateJoinState: (
      this: SyncAccumulator,
      roomId: string,
      data: Record<string, unknown>,
      fromDatabase?: boolean
    ) => void;
  };
  const sdkAccumulateJoinState = syncProto.accumulateJoinState;
  syncProto.accumulateJoinState = function accumulateJoinState(roomId, data, fromDatabase = false) {
    const prevTimeline = savedRoom(this, roomId)?._timeline;
    const previousTrust = trustingSavedEventTs;
    trustingSavedEventTs = Boolean(fromDatabase);
    try {
      sdkAccumulateJoinState.call(this, roomId, data, fromDatabase);
    } finally {
      trustingSavedEventTs = previousTrust;
    }
    const room = savedRoom(this, roomId);
    const incoming =
      isRecord(data.timeline) && Array.isArray(data.timeline.events)
        ? data.timeline.events
        : undefined;
    const client = observingClients.get(this);
    const liveRoom = client?.getRoom(roomId);
    const stamped = preserveReceiptEventTimestamps(
      room?._receipts,
      roomId,
      incoming,
      prevTimeline,
      liveRoom ?? undefined,
      client?.getUserId()
    );
    if (!fromDatabase && stamped && client)
      stampListeners.forEach((listener) => listener(client, true));
  };
};
