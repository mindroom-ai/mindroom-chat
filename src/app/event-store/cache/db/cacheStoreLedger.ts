import {
  ATTACHMENT_REFERENCES_BY_ROOM_INDEX,
  ATTACHMENT_REFERENCES_STORE,
  EVENTS_BY_SCOPE_TS_INDEX,
  EVENTS_STORE,
  MAX_EVENT_ID,
  MAX_EVENT_TS,
  ROOM_LEDGER_STORE,
  type CachedAttachmentReferenceRecord,
  type CachedEventRecord,
  type CachedRoomLedgerRecord,
} from './cacheStoreSchema';
import { noteEvictionBytesFreed } from './cacheEvictionProof';

// ISSUE-207 P2.2 commit 1: room byte/activity ledger.
//
// Ledger deltas are computed inside the SAME readwrite transaction as
// the event puts/deletes so ledger totals stay consistent with the
// events store. The flow inside each save/delete transaction is:
//
//   1. `readBaseline` schedules a ledger.get(roomId), and if
//      missing, a bounded sum-scan over just this room to seed the
//      baseline. Both happen BEFORE the caller schedules any event
//      put/delete, so the baseline reflects the pre-write state.
//   2. The caller schedules event puts/deletes, and for each records
//      the exact delta via `notePut` / `noteDelete`.
//   3. `finalize` — writes ledger row = baseline + accumulated deltas,
//      scheduled from the last put/delete's onsuccess so all deltas
//      are known.
//
// Pure IDB request callbacks throughout (no async/await) — awaiting on
// a JS promise between IDB requests lets the transaction auto-commit.

export type EventsIndexLike = {
  openCursor: (
    range?: IDBKeyRange,
    direction?: IDBCursorDirection
  ) => IDBRequest<IDBCursorWithValue | null>;
};

export type EventsStoreLike = {
  index: (name: string) => EventsIndexLike;
};

export type LedgerStoreLike = {
  get: (key: IDBValidKey) => IDBRequest<CachedRoomLedgerRecord | undefined>;
  put: (value: CachedRoomLedgerRecord) => IDBRequest<IDBValidKey>;
  delete: (key: IDBValidKey) => IDBRequest<undefined>;
  transaction?: Partial<Pick<IDBTransaction, 'addEventListener' | 'db'>>;
};

type LedgerBaseline = Pick<
  CachedRoomLedgerRecord,
  'approxBytes' | 'eventCount' | 'lastActivityTs' | 'pinned' | 'threadBytes' | 'recallBytes'
>;

type LedgerAccumulator = {
  bytesDelta: number;
  threadDelta: number;
  recallDelta: number;
  countDelta: number;
  latestActivityTsSeen: number;
};

const createAccumulator = (): LedgerAccumulator => ({
  bytesDelta: 0,
  threadDelta: 0,
  recallDelta: 0,
  countDelta: 0,
  latestActivityTsSeen: 0,
});

const readOrBootstrapBaseline = (
  ledgerStore: LedgerStoreLike,
  eventsStore: EventsStoreLike,
  roomId: string,
  onReady: (baseline: LedgerBaseline) => void
): void => {
  const readRequest = ledgerStore.get(roomId);
  readRequest.onsuccess = () => {
    const currentLedger = readRequest.result;
    // Derivatives may arrive before the first event write seeds an older room's ledger.
    if (
      currentLedger &&
      (currentLedger.eventCount || (!currentLedger.threadBytes && !currentLedger.recallBytes))
    ) {
      onReady(currentLedger);
      return;
    }
    // Missing — bootstrap by sum-scanning this room only.
    const index = eventsStore.index(EVENTS_BY_SCOPE_TS_INDEX);
    const range = IDBKeyRange.bound(
      [roomId, '', 0, ''],
      [roomId, MAX_EVENT_ID, MAX_EVENT_TS, MAX_EVENT_ID]
    );
    let approxBytes = (currentLedger?.threadBytes ?? 0) + (currentLedger?.recallBytes ?? 0);
    let eventCount = 0;
    let lastActivityTs = 0;

    const cursorRequest = index.openCursor(range);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) {
        onReady({ ...currentLedger, approxBytes, eventCount, lastActivityTs });
        return;
      }
      const record = cursor.value as CachedEventRecord;
      approxBytes += typeof record.approxBytes === 'number' ? record.approxBytes : 0;
      eventCount += 1;
      if (typeof record.ts === 'number' && record.ts > lastActivityTs) {
        lastActivityTs = record.ts;
      }
      cursor.continue();
    };
  };
};

const writeUpdatedLedger = (
  ledgerStore: LedgerStoreLike,
  roomId: string,
  baseline: LedgerBaseline,
  acc: LedgerAccumulator
): void => {
  const previousThread = baseline.threadBytes ?? 0;
  const previousRecall = baseline.recallBytes ?? 0;
  const threadBytes = Math.max(0, previousThread + acc.threadDelta);
  const recallBytes = Math.max(0, previousRecall + acc.recallDelta);
  const nextBytes =
    Math.max(0, baseline.approxBytes - previousThread - previousRecall + acc.bytesDelta) +
    threadBytes +
    recallBytes;
  const nextCount = Math.max(0, baseline.eventCount + acc.countDelta);
  const nextLastActivityTs = Math.max(baseline.lastActivityTs, acc.latestActivityTsSeen);
  const freedBytes = baseline.approxBytes - nextBytes;
  if (freedBytes > 0) {
    ledgerStore.transaction?.addEventListener?.(
      'complete',
      () => noteEvictionBytesFreed(ledgerStore.transaction?.db, freedBytes),
      { capture: true, once: true }
    );
  }

  if (nextCount === 0 && nextBytes === 0 && !baseline.pinned) {
    ledgerStore.delete(roomId);
    return;
  }

  const nextLedger: CachedRoomLedgerRecord = {
    roomId,
    approxBytes: nextBytes,
    ...(threadBytes && { threadBytes }),
    ...(recallBytes && { recallBytes }),
    eventCount: nextCount,
    lastActivityTs: nextLastActivityTs,
    ...(baseline.pinned !== undefined ? { pinned: baseline.pinned } : {}),
  };
  ledgerStore.put(nextLedger);
};

/** Fact-only mutations share the ledger but never bootstrap it by scanning raw history. */
export const adjustThreadBytes = (
  txn: IDBTransaction,
  roomId: string,
  delta: number | 'clear',
  recallDelta = 0
) => {
  if (!delta && !recallDelta) return;
  const ledger = txn.objectStore(ROOM_LEDGER_STORE);
  const request = ledger.get(roomId);
  request.onsuccess = () => {
    const previous = request.result as CachedRoomLedgerRecord | undefined;
    const baseline = previous ?? { approxBytes: 0, eventCount: 0, lastActivityTs: 0 };
    const threadDelta = delta === 'clear' ? -(previous?.threadBytes ?? 0) : delta;
    if (threadDelta || recallDelta)
      writeUpdatedLedger(ledger, roomId, baseline, {
        ...createAccumulator(),
        threadDelta,
        recallDelta,
      });
  };
};

/** Recall derivatives count toward eviction, not text download depth. */
export const adjustRecallBytes = (txn: IDBTransaction, roomId: string, delta: number) => {
  if (!delta) return;
  const ledger = txn.objectStore(ROOM_LEDGER_STORE);
  const apply = (baseline: LedgerBaseline) =>
    writeUpdatedLedger(ledger, roomId, baseline, { ...createAccumulator(), recallDelta: delta });
  if (delta > 0 && txn.objectStoreNames.contains(EVENTS_STORE)) {
    // An eligible source can be a root in META_STORE or belong to pre-ledger history.
    readOrBootstrapBaseline(ledger, txn.objectStore(EVENTS_STORE), roomId, apply);
    return;
  }
  // A summary or attachment can enqueue a repair without writing raw events.
  const request = ledger.get(roomId);
  request.onsuccess = () => {
    const current = request.result as CachedRoomLedgerRecord | undefined;
    if (delta > 0 || current?.recallBytes)
      apply(current ?? { approxBytes: 0, eventCount: 0, lastActivityTs: 0 });
  };
};

/**
 * Tracker instance per readwrite transaction. Records deltas as event
 * puts/deletes complete, then writes the final ledger row.
 *
 * Usage pattern (inside the caller's IDB txn):
 *
 *   const ledger = createLedgerTracker(roomId);
 *   ledger.readBaseline(ledgerStore, eventsStore, () => {
 *     // ... schedule your event.get → put chains, calling notePut inside
 *     // each onsuccess ...
 *   });
 *   // From the LAST put's onsuccess:
 *   ledger.finalize(ledgerStore);
 */
export type LedgerTracker = {
  /**
   * Schedule the ledger baseline read (get + optional bootstrap
   * sum-scan). The `onReady` callback fires as soon as the baseline is
   * captured — the caller schedules event puts/deletes from inside
   * `onReady` so the bootstrap sum reflects ONLY the pre-write state.
   */
  readBaseline: (
    ledgerStore: LedgerStoreLike,
    eventsStore: EventsStoreLike,
    onReady: () => void
  ) => void;
  noteFacts: (delta: number) => void;
  notePut: (newRecord: CachedEventRecord, previous: CachedEventRecord | undefined) => void;
  noteDelete: (previous: CachedEventRecord | undefined) => void;
  /**
   * Write the ledger row. Callers schedule this from the last
   * put/delete's onsuccess so all deltas are recorded.
   */
  finalize: (ledgerStore: LedgerStoreLike) => void;
};

export const createLedgerTracker = (roomId: string): LedgerTracker => {
  const acc = createAccumulator();
  let baseline: LedgerBaseline | undefined;

  return {
    readBaseline: (ledgerStore, eventsStore, onReady) => {
      readOrBootstrapBaseline(ledgerStore, eventsStore, roomId, (result) => {
        baseline = result;
        onReady();
      });
    },
    noteFacts: (delta) => {
      acc.threadDelta += delta;
    },
    notePut: (newRecord, previous) => {
      const previousBytes =
        previous && typeof previous.approxBytes === 'number' ? previous.approxBytes : 0;
      acc.bytesDelta += newRecord.approxBytes - previousBytes;
      if (!previous) acc.countDelta += 1;
      if (newRecord.ts > acc.latestActivityTsSeen) {
        acc.latestActivityTsSeen = newRecord.ts;
      }
    },
    noteDelete: (previous) => {
      if (!previous) return;
      acc.bytesDelta -= typeof previous.approxBytes === 'number' ? previous.approxBytes : 0;
      acc.countDelta -= 1;
    },
    finalize: (ledgerStore) => {
      if (!baseline) return;
      writeUpdatedLedger(ledgerStore, roomId, baseline, acc);
    },
  };
};

// ---------- Read-only accessor ----------

export const readLedgerSnapshot = async (db: IDBDatabase): Promise<CachedRoomLedgerRecord[]> => {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(ROOM_LEDGER_STORE, 'readonly');
    const store = transaction.objectStore(ROOM_LEDGER_STORE);
    const rows: CachedRoomLedgerRecord[] = [];
    const cursorRequest = store.openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      rows.push(cursor.value as CachedRoomLedgerRecord);
      cursor.continue();
    };
    cursorRequest.onerror = () => reject(cursorRequest.error);
    transaction.oncomplete = () => resolve(rows);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
};

/** The text cap includes essential sidecars but not optional media. */
export const readRoomTextBytesInDb = (db: IDBDatabase, roomId: string): Promise<number> => {
  return new Promise((resolve, reject) => {
    const txn = db.transaction([ROOM_LEDGER_STORE, ATTACHMENT_REFERENCES_STORE], 'readonly');
    const ledger = txn.objectStore(ROOM_LEDGER_STORE).get(roomId);
    const references = txn
      .objectStore(ATTACHMENT_REFERENCES_STORE)
      .index(ATTACHMENT_REFERENCES_BY_ROOM_INDEX)
      .getAll(roomId);
    txn.oncomplete = () => {
      const bytesByUri = new Map<string, number>();
      for (const row of references.result as CachedAttachmentReferenceRecord[]) {
        if (!row.mxcUri || !row.essential || row.status !== 'cached') continue;
        bytesByUri.set(row.mxcUri, Math.max(row.byteLength, bytesByUri.get(row.mxcUri) ?? 0));
      }
      const row = ledger.result as CachedRoomLedgerRecord | undefined;
      const textBytes = (row?.approxBytes ?? 0) - (row?.recallBytes ?? 0);
      resolve([...bytesByUri.values()].reduce((total, bytes) => total + bytes, textBytes));
    };
    txn.onabort = txn.onerror = () => reject(txn.error);
  });
};
