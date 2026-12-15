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
const savedTargets = new WeakMap<ReceiptAccumulator, Map<string, Set<SavedReceipt>>>();
let trustingSavedEventTs = false;

// Event observations may precede /sync, or arrive after its receipts have been accumulated.
type Observation = { ts: number; source?: WeakRef<MatrixClient> };
const observedTargets = new Map<string, Map<string, Observation>>();
const syncs = new Set<WeakRef<SyncAccumulator>>();
const registeredSyncs = new WeakSet<SyncAccumulator>();
const storedRooms = (sync: SyncAccumulator) =>
  (
    sync as unknown as {
      joinRooms?: Record<string, { _timeline?: unknown[]; _receipts?: unknown }>;
    }
  ).joinRooms;

export const observedReceiptTargetTs = (
  roomId: string,
  eventId: string,
  client: MatrixClient
): number | undefined => {
  const observation = observedTargets.get(roomId)?.get(eventId);
  return client && observation?.source?.deref() === client ? observation.ts : undefined;
};

export const rememberObservedReceiptTargetTs = (
  roomId: string,
  eventId: string,
  ts: number,
  client?: MatrixClient
): void => {
  if (!eventId.startsWith('$') || !Number.isFinite(ts)) return;
  const targets = observedTargets.get(roomId) ?? new Map<string, Observation>();
  const previous = targets.get(eventId);
  if (previous?.ts === ts && previous.source?.deref() === client) return;
  observedTargets.delete(roomId);
  observedTargets.set(roomId, targets);
  targets.delete(eventId);
  targets.set(eventId, { ts, ...(client && { source: new WeakRef(client) }) });
  if (targets.size > 512) targets.delete(targets.keys().next().value!);
  if (observedTargets.size > 256) observedTargets.delete(observedTargets.keys().next().value!);
  for (const ref of syncs) {
    const sync = ref.deref();
    if (!sync) syncs.delete(ref);
    const receipts = sync && storedRooms(sync)?.[roomId]?._receipts;
    if (receipts instanceof ReceiptAccumulator) {
      for (const entry of savedTargets.get(receipts)?.get(eventId) ?? []) stampTarget(entry, ts);
    }
  }
};

const stampTarget = (entry: ReceiptEntry, ts: number | undefined) => {
  if (ts !== undefined && readSavedReceiptEventTs(entry.data) === undefined)
    entry.data = { ...entry.data, [SAVED_RECEIPT_EVENT_TS_KEY]: ts };
};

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
    if (entry.eventId !== eventId) continue;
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
  pending.forEach((entry) => {
    const ts = tsById.get(entry.eventId);
    if (ts !== undefined) entry.data = { ...entry.data, [SAVED_RECEIPT_EVENT_TS_KEY]: ts };
  });
};

function consumeEphemeralEvents(this: ReceiptAccumulator, events: IMinimalEvent[] | undefined) {
  const receipts = receiptsOf(this);
  const byTarget = savedTargets.get(this) ?? new Map<string, Set<SavedReceipt>>();
  savedTargets.set(this, byTarget);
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
          const key = JSON.stringify([threadOf(receipt) ?? '', type, userId]);
          const previous = receipts.get(key);
          if (previous) {
            const refs = byTarget.get(previous.eventId);
            refs?.delete(previous);
            if (refs?.size === 0) byTarget.delete(previous.eventId);
          }
          receipts.set(key, receipt);
          const refs = byTarget.get(eventId) ?? new Set<SavedReceipt>();
          refs.add(receipt);
          byTarget.set(eventId, refs);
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
    if (!registeredSyncs.has(this)) {
      registeredSyncs.add(this);
      syncs.add(new WeakRef(this));
    }
    const prevTimeline = storedRooms(this)?.[roomId]?._timeline;
    const previousTrust = trustingSavedEventTs;
    trustingSavedEventTs = Boolean(fromDatabase);
    try {
      sdkAccumulateJoinState.call(this, roomId, data, fromDatabase);
    } finally {
      trustingSavedEventTs = previousTrust;
    }
    const room = storedRooms(this)?.[roomId];
    const incoming =
      isRecord(data.timeline) && Array.isArray(data.timeline.events)
        ? data.timeline.events
        : undefined;
    if (room?._receipts instanceof ReceiptAccumulator) {
      preserveReceiptEventTimestamps(room._receipts, incoming, prevTimeline);
      const targets = observedTargets.get(roomId);
      if (targets) {
        for (const entry of receiptsOf(room._receipts).values())
          stampTarget(entry, targets.get(entry.eventId)?.ts);
      }
    }
  };
};
