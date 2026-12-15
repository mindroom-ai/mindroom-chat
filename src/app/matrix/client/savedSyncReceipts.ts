import { ReceiptType, type MatrixClient } from 'matrix-js-sdk';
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

const RECEIPT_TYPES = new Set<string>([ReceiptType.Read, ReceiptType.ReadPrivate]);
const savedReceipts = new WeakMap<ReceiptAccumulator, Map<string, SavedReceipt>>();
let trustingSavedEventTs = false;

export type ReceiptTarget = { ts: number; threadId?: string };
const roomOf = (sync: SyncAccumulator, roomId: string) =>
  (
    sync as unknown as {
      joinRooms?: Record<string, { _timeline?: unknown[]; _receipts?: unknown }>;
    }
  ).joinRooms?.[roomId];
const observed = new WeakMap<SyncAccumulator, Map<string, ReceiptTarget>>();
const observationKey = (roomId: string, eventId: string) => JSON.stringify([roomId, eventId]);
const explicitThread = (id: unknown) => (typeof id === 'string' && id !== 'main' ? id : undefined);

const stamp = (entry: ReceiptEntry, target: ReceiptTarget | undefined) => {
  const threadId = explicitThread(entry.data.thread_id);
  if (
    target &&
    (!threadId || threadId === target.threadId) &&
    readSavedReceiptEventTs(entry.data) === undefined
  )
    entry.data = { ...entry.data, [SAVED_RECEIPT_EVENT_TS_KEY]: target.ts };
};

export const rememberObservedReceiptTarget = (
  mx: MatrixClient,
  roomId: string,
  eventId: string,
  target: ReceiptTarget
) => {
  const sync = (mx.store as unknown as { backend?: { syncAccumulator?: SyncAccumulator } })?.backend
    ?.syncAccumulator;
  if (!sync) return;
  const targets = observed.get(sync) ?? new Map<string, ReceiptTarget>();
  observed.set(sync, targets);
  const key = observationKey(roomId, eventId);
  targets.delete(key);
  targets.set(key, target);
  if (targets.size > 512) targets.delete(targets.keys().next().value!);
  const receipts = roomOf(sync, roomId)?._receipts;
  if (receipts instanceof ReceiptAccumulator)
    for (const entry of receiptsOf(receipts).values())
      if (entry.eventId === eventId) stamp(entry, target);
};

/** Wire relations stay available even for encrypted events. Undefined means ownership is unknown. */
export const receiptTargetThreadId = (
  event: Record<string, unknown>,
  findParent: (id: string) => Record<string, unknown> | undefined
): string | undefined => {
  const relation = isRecord(event.content) ? event.content['m.relates_to'] : undefined;
  if (!isRecord(relation) || typeof relation.event_id !== 'string') return 'main';
  if (relation.rel_type === 'm.thread')
    return relation.event_id !== event.event_id ? relation.event_id : 'main';
  if (relation.rel_type !== 'm.replace') return 'main';
  const parent = findParent(relation.event_id);
  if (!parent) return undefined;
  const parentRelation = isRecord(parent.content) ? parent.content['m.relates_to'] : undefined;
  return isRecord(parentRelation) &&
    parentRelation.rel_type === 'm.thread' &&
    typeof parentRelation.event_id === 'string' &&
    parentRelation.event_id !== parent.event_id
    ? parentRelation.event_id
    : 'main';
};

export function* receiptTargetEvents(raw: unknown): Iterable<[string, Record<string, unknown>]> {
  const bundle = (event: Record<string, unknown>) => {
    const relations = isRecord(event.unsigned) && event.unsigned['m.relations'];
    return isRecord(relations) ? relations : undefined;
  };
  if (!isRecord(raw)) return;
  const relations = bundle(raw);
  const thread = relations?.['m.thread'];
  for (const event of [
    raw,
    ...(isRecord(thread) ? [thread.latest_event, thread['io.mindroom.latest_reply']] : []),
  ]) {
    if (!isRecord(event) || typeof event.event_id !== 'string') continue;
    yield [event.event_id, event];
    const edit = bundle(event)?.['m.replace'];
    if (isRecord(edit) && typeof edit.event_id === 'string') yield [edit.event_id, edit];
  }
}

// `RoomEvent.Receipt` is emitted before setSyncData sanitizes the network payload. Only events
// obtained from the local store, not arbitrary receipts with a saved key, can seed live reads.
const replayedReceipts = new WeakSet<object>();
export const trustSavedReceiptEvents = (events: readonly IMinimalEvent[]): void => {
  for (const event of events) if (event.type === 'm.receipt') replayedReceipts.add(event);
};
export const isSavedReceiptEvent = (event: object): boolean => replayedReceipts.has(event);

const receiptsOf = (accumulator: ReceiptAccumulator): Map<string, SavedReceipt> => {
  let receipts = savedReceipts.get(accumulator);
  if (!receipts) {
    receipts = new Map();
    savedReceipts.set(accumulator, receipts);
  }
  return receipts;
};

const threadOf = (receipt: SavedReceipt): string | undefined =>
  typeof receipt.data.thread_id === 'string' ? receipt.data.thread_id : undefined;

const sanitizeReceiptData = (
  data: Record<string, unknown>,
  receipts: Map<string, SavedReceipt>,
  eventId: string
): Record<string, unknown> => {
  const clean =
    !trustingSavedEventTs && SAVED_RECEIPT_EVENT_TS_KEY in data
      ? Object.fromEntries(Object.entries(data).filter(([k]) => k !== SAVED_RECEIPT_EVENT_TS_KEY))
      : data;
  if (readSavedReceiptEventTs(clean) !== undefined) return clean;
  for (const entry of receipts.values()) {
    if (entry.eventId !== eventId || entry.data.thread_id !== data.thread_id) continue;
    const ts = readSavedReceiptEventTs(entry.data);
    if (ts !== undefined) return { ...clean, [SAVED_RECEIPT_EVENT_TS_KEY]: ts };
  }
  return clean;
};

/** Stamps unstamped receipts in `accumulator` with their target's `origin_server_ts` from `eventLists`. */
export const preserveReceiptEventTimestamps = (
  accumulator: unknown,
  ...eventLists: ReadonlyArray<ReadonlyArray<unknown> | undefined>
): void => {
  if (!(accumulator instanceof ReceiptAccumulator)) return;
  const saved = savedReceipts.get(accumulator);
  const native = accumulator as unknown as {
    allUnthreaded?: () => Iterable<[string, ReceiptEntry]>;
    allThreaded?: () => Iterable<[string, ReceiptEntry]>;
  };
  const entries: ReceiptEntry[] = saved
    ? [...saved.values()]
    : [...(native.allUnthreaded?.() ?? []), ...(native.allThreaded?.() ?? [])].map(([, r]) => r);
  const pending = entries.filter((entry) => readSavedReceiptEventTs(entry.data) === undefined);
  if (pending.length === 0) return;

  const events = new Map<string, Record<string, unknown>>();
  for (const list of eventLists)
    for (const item of list ?? []) {
      const raw = isRecord(item) && isRecord(item.event) ? item.event : item;
      for (const [id, event] of receiptTargetEvents(raw))
        if (!events.has(id)) events.set(id, event);
    }
  for (const entry of pending) {
    const event = events.get(entry.eventId);
    const ts = event?.origin_server_ts;
    if (event && typeof ts === 'number' && Number.isFinite(ts)) {
      const threadId = receiptTargetThreadId(event, (id) => events.get(id));
      stamp(entry, { ts, ...(threadId && { threadId }) });
    }
  }
};

function consumeEphemeralEvents(this: ReceiptAccumulator, events: IMinimalEvent[] | undefined) {
  const receipts = receiptsOf(this);
  events?.forEach((event) => {
    if (event.type !== 'm.receipt' || !isRecord(event.content)) return;
    Object.entries(event.content).forEach(([eventId, byType]) => {
      if (!isRecord(byType)) return;
      Object.entries(byType).forEach(([type, byUser]) => {
        if (!RECEIPT_TYPES.has(type) || !isRecord(byUser)) return;
        Object.entries(byUser).forEach(([userId, data]) => {
          if (!isRecord(data)) return;
          const receipt = {
            eventId,
            type,
            userId,
            data: sanitizeReceiptData(data, receipts, eventId),
          };
          // The server sends a user's receipts of one type and thread in order: the last wins.
          receipts.set(JSON.stringify([threadOf(receipt) ?? '', type, userId]), receipt);
        });
      });
    });
  });
}

function buildAccumulatedReceiptEvent(
  this: ReceiptAccumulator,
  roomId: string
): IMinimalEvent | null {
  const receipts = [...receiptsOf(this).values()];
  if (receipts.length === 0) return null;
  const content: Record<string, Record<string, Record<string, unknown>>> = {};
  // Unthreaded receipts last, so they keep the place a thread receipt on their event wanted.
  const ordered = [
    ...receipts.filter((receipt) => threadOf(receipt) !== undefined),
    ...receipts.filter((receipt) => threadOf(receipt) === undefined),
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
    const prevTimeline = roomOf(this, roomId)?._timeline;
    const previousTrust = trustingSavedEventTs;
    trustingSavedEventTs = Boolean(fromDatabase);
    try {
      sdkAccumulateJoinState.call(this, roomId, data, fromDatabase);
    } finally {
      trustingSavedEventTs = previousTrust;
    }
    const room = roomOf(this, roomId);
    const incoming =
      isRecord(data.timeline) && Array.isArray(data.timeline.events)
        ? data.timeline.events
        : undefined;
    if (room?._receipts instanceof ReceiptAccumulator) {
      preserveReceiptEventTimestamps(room._receipts, incoming, prevTimeline);
      const targets = observed.get(this);
      if (targets)
        for (const entry of receiptsOf(room._receipts).values())
          stamp(entry, targets.get(observationKey(roomId, entry.eventId)));
    }
  };
};
