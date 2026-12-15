import { ReceiptType, type MatrixClient, type Room } from 'matrix-js-sdk';
import { ReceiptAccumulator } from 'matrix-js-sdk/lib/receipt-accumulator';
import { SyncAccumulator, type IMinimalEvent } from 'matrix-js-sdk/lib/sync-accumulator';
import { isRecord } from '../../lib/isRecord';
import { threadSummaryPreviews } from '../threadSummaryPreviews';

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

export const SAVED_THREAD_RECEIPT_TARGET_TS_KEY = 'io.mindroom.saved_thread_receipt_target_ts.v2';
export const isThreadReceipt = (id: unknown): id is string =>
  typeof id === 'string' && id.startsWith('$');

const proofKey = (threadId: unknown) =>
  isThreadReceipt(threadId) ? SAVED_THREAD_RECEIPT_TARGET_TS_KEY : SAVED_RECEIPT_EVENT_TS_KEY;

export const readSavedReceiptEventTs = (receipt: unknown): number | undefined => {
  const ts = isRecord(receipt) ? receipt[proofKey(receipt.thread_id)] : undefined;
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : undefined;
};

const replayedReceipts = new WeakSet<object>();
const prepared = new WeakMap<object, number>();
/** Share an already validated timestamp between live ingestion and saved sync. */
export const prepareReceiptTargetTs = (data: Record<string, unknown>, ts: number) => {
  prepared.set(data, ts);
};
// Only getSavedSync replay may supply these local fields. Live receipts can precede accumulation.
export const trustSavedReceiptEvents = (events: readonly IMinimalEvent[]): void => {
  for (const event of events) if (event.type === 'm.receipt') replayedReceipts.add(event);
};
export const trustedReceiptTargetTs = (event: object, data: Record<string, unknown>) =>
  prepared.get(data) ?? (replayedReceipts.has(event) ? readSavedReceiptEventTs(data) : undefined);

export const ingestReceiptTargetTs = (event: object, data: Record<string, unknown>) => {
  if (!replayedReceipts.has(event)) {
    delete data[SAVED_RECEIPT_EVENT_TS_KEY];
    delete data[SAVED_THREAD_RECEIPT_TARGET_TS_KEY];
  }
  return trustedReceiptTargetTs(event, data);
};

const saveRequests = new WeakMap<MatrixClient, () => void>();
export const onSavedReceiptTargetStamped = (mx: MatrixClient, save: () => void) => {
  saveRequests.set(mx, save);
  return () => {
    saveRequests.delete(mx);
  };
};

const keyOf = (threadId: unknown, type: string, userId: string) =>
  JSON.stringify([threadId ?? '', type, userId]);

/** Only an actual saved-sync receipt, not an SDK synthetic receipt, becomes durable. */
export const preserveOwnThreadTarget = (
  room: Room,
  eventId: string,
  type: string,
  data: Record<string, unknown>,
  ts: number
) => {
  prepareReceiptTargetTs(data, ts);
  const { client, roomId } = room;
  const sync = (client?.store as { backend?: { syncAccumulator?: SavedSync } } | undefined)?.backend
    ?.syncAccumulator;
  const accumulator = sync?.joinRooms?.[roomId]?._receipts;
  if (!(accumulator instanceof ReceiptAccumulator)) return;
  const receipts = savedReceipts.get(accumulator);
  if (!receipts) return;
  const userId = client.getSafeUserId();
  const saved = receipts.get(keyOf(data.thread_id, type, userId));
  let changed = false;
  if (saved?.eventId === eventId && readSavedReceiptEventTs(saved.data) !== ts) {
    saved.data = { ...saved.data, [SAVED_THREAD_RECEIPT_TARGET_TS_KEY]: ts };
    changed = true;
  }
  for (const type of RECEIPT_TYPES) {
    for (const scope of ['', 'main']) {
      const unthreaded = receipts.get(keyOf(scope, type, userId));
      if (unthreaded?.eventId !== eventId || readSavedReceiptEventTs(unthreaded.data) !== undefined)
        continue;
      unthreaded.data = { ...unthreaded.data, [SAVED_RECEIPT_EVENT_TS_KEY]: ts };
      changed = true;
    }
  }
  if (changed) saveRequests.get(client)?.();
};

/** Prove ownership from wire relations, not SDK placement or the receipt's thread_id. */
export const receiptTargetThreadId = (
  roomId: string | undefined,
  raw: Record<string, unknown> | undefined,
  find: (id: string) => Record<string, unknown> | undefined
): string | undefined => {
  const visited = new Set<unknown>();
  while (
    raw &&
    (raw.room_id === undefined || raw.room_id === roomId) &&
    !visited.has(raw.event_id)
  ) {
    visited.add(raw.event_id);
    if (isRecord(raw.unsigned) && raw.unsigned.redacted_because) return undefined;
    const relation = isRecord(raw.content) && raw.content['m.relates_to'];
    if (raw.state_key !== undefined || !isRecord(relation) || typeof relation.rel_type !== 'string')
      return 'main';
    if (typeof relation.event_id !== 'string' || visited.has(relation.event_id)) return undefined;
    if (relation.rel_type === 'm.thread') return relation.event_id;
    raw = find(relation.event_id);
  }
  return undefined;
};

/** The detached events carried with a timeline event, including edits of bundled replies. */
export function* receiptTargetEvents(
  raw: Record<string, unknown>
): Generator<Record<string, unknown>> {
  yield raw;
  const relations = isRecord(raw.unsigned) && raw.unsigned['m.relations'];
  if (!isRecord(relations)) return;
  const edit = relations['m.replace'];
  if (isRecord(edit)) yield edit;
  const thread = relations['m.thread'];
  if (!isRecord(thread)) return;
  for (const reply of [thread.latest_event, ...threadSummaryPreviews(thread)]) {
    if (!isRecord(reply)) continue;
    yield reply;
    const bundles = isRecord(reply.unsigned) && reply.unsigned['m.relations'];
    if (isRecord(bundles) && isRecord(bundles['m.replace'])) yield bundles['m.replace'];
  }
}

type ReceiptEntry = { eventId: string; data: Record<string, unknown> };
type SavedReceipt = ReceiptEntry & { type: string; userId: string };

const RECEIPT_TYPES = new Set<string>([ReceiptType.Read, ReceiptType.ReadPrivate]);
const savedReceipts = new WeakMap<ReceiptAccumulator, Map<string, SavedReceipt>>();
let trustingSavedEventTs = false;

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
  before: ReadonlyMap<string, SavedReceipt>,
  eventId: string,
  userId: string
): Record<string, unknown> => {
  const {
    [SAVED_RECEIPT_EVENT_TS_KEY]: _legacy,
    [SAVED_THREAD_RECEIPT_TARGET_TS_KEY]: _thread,
    ...clean
  } = data;
  const key = proofKey(data.thread_id);
  const ts =
    prepared.get(data) ?? (trustingSavedEventTs ? readSavedReceiptEventTs(data) : undefined);
  if (ts !== undefined) return { ...clean, [key]: ts };
  if (!isThreadReceipt(data.thread_id)) return clean;
  // Thread ownership can only be reused within the same thread and reader's receipts.
  for (const type of RECEIPT_TYPES) {
    const position = keyOf(data.thread_id, type, userId);
    for (const previous of [receipts.get(position), before.get(position)]) {
      const known =
        previous?.eventId === eventId ? readSavedReceiptEventTs(previous.data) : undefined;
      if (known !== undefined) return { ...clean, [key]: known };
    }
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
  const pending = entries.filter(
    (entry) =>
      !isThreadReceipt(entry.data.thread_id) && readSavedReceiptEventTs(entry.data) === undefined
  );
  if (pending.length === 0) return;

  const needed = new Set(pending.map((entry) => entry.eventId));
  const tsById = new Map<string, number>();
  for (const list of eventLists) {
    for (const item of list ?? []) {
      const raw = isRecord(item) && isRecord(item.event) ? item.event : item;
      if (!isRecord(raw) || typeof raw.event_id !== 'string' || !needed.has(raw.event_id)) continue;
      if (typeof raw.origin_server_ts === 'number' && Number.isFinite(raw.origin_server_ts)) {
        tsById.set(raw.event_id, raw.origin_server_ts);
        if (tsById.size === needed.size) break;
      }
    }
    if (tsById.size === needed.size) break;
  }
  // An unthreaded receipt can shadow a proven threaded receipt on an off-timeline target.
  for (const { eventId, data } of entries) {
    if (!needed.has(eventId) || tsById.has(eventId)) continue;
    const ts = readSavedReceiptEventTs(data);
    if (ts !== undefined) tsById.set(eventId, ts);
  }
  pending.forEach((entry) => {
    const ts = tsById.get(entry.eventId);
    if (ts !== undefined) entry.data = { ...entry.data, [SAVED_RECEIPT_EVENT_TS_KEY]: ts };
  });
};

function consumeEphemeralEvents(this: ReceiptAccumulator, events: IMinimalEvent[] | undefined) {
  if (!events?.some((event) => event.type === 'm.receipt')) return;
  const receipts = receiptsOf(this);
  const before = new Map(receipts);
  const knownTargets = new Map<string, number>();
  const rememberTarget = ({ eventId, data }: ReceiptEntry) => {
    const ts = readSavedReceiptEventTs(data);
    if (ts !== undefined) knownTargets.set(eventId, ts);
  };
  before.forEach(rememberTarget);
  events.forEach((event) => {
    if (event.type !== 'm.receipt' || !isRecord(event.content)) return;
    Object.entries(event.content).forEach(([eventId, byType]) => {
      if (!isRecord(byType)) return;
      Object.entries(byType).forEach(([type, byUser]) => {
        if (!RECEIPT_TYPES.has(type) || !isRecord(byUser)) return;
        Object.entries(byUser).forEach(([userId, data]) => {
          if (!isRecord(data)) return;
          const key = keyOf(data.thread_id, type, userId);
          const receipt = {
            eventId,
            type,
            userId,
            data: sanitizeReceiptData(data, receipts, before, eventId, userId),
          };
          rememberTarget(receipt);
          // The server sends a user's receipts of one type and thread in order: the last wins.
          receipts.set(key, receipt);
        });
      });
    });
  });
  // Unthreaded receipts need only the event time, even if its proof was replaced in this batch.
  if (!knownTargets.size) return;
  for (const receipt of receipts.values()) {
    const { eventId, data } = receipt;
    if (isThreadReceipt(data.thread_id) || readSavedReceiptEventTs(data) !== undefined) continue;
    const ts = knownTargets.get(eventId);
    if (ts !== undefined) receipt.data = { ...data, [SAVED_RECEIPT_EVENT_TS_KEY]: ts };
  }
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

type SavedSync = { joinRooms?: Record<string, { _timeline?: unknown[]; _receipts?: unknown }> };

/** Patch the SDK's receipt accumulator before any sync store starts. */
export const keepEveryReceiptInSavedSync = (): void => {
  const accumulator = ReceiptAccumulator.prototype;
  if (accumulator.consumeEphemeralEvents === consumeEphemeralEvents) return;
  accumulator.consumeEphemeralEvents = consumeEphemeralEvents;
  accumulator.buildAccumulatedReceiptEvent = buildAccumulatedReceiptEvent;

  const syncProto = SyncAccumulator.prototype as unknown as {
    accumulateJoinState: (
      this: SavedSync,
      roomId: string,
      data: Record<string, unknown>,
      fromDatabase?: boolean
    ) => void;
  };
  const sdkAccumulateJoinState = syncProto.accumulateJoinState;
  syncProto.accumulateJoinState = function accumulateJoinState(roomId, data, fromDatabase = false) {
    const prevTimeline = this.joinRooms?.[roomId]?._timeline;
    const previousTrust = trustingSavedEventTs;
    trustingSavedEventTs = Boolean(fromDatabase);
    try {
      sdkAccumulateJoinState.call(this, roomId, data, fromDatabase);
    } finally {
      trustingSavedEventTs = previousTrust;
    }
    const room = this.joinRooms?.[roomId];
    const incoming =
      isRecord(data.timeline) && Array.isArray(data.timeline.events)
        ? data.timeline.events
        : undefined;
    if (room) preserveReceiptEventTimestamps(room._receipts, incoming, prevTimeline);
  };
};
