import {
  beginKeywordRoom,
  getKeywordRoom,
  keywordDirtyPage,
  keywordGateCurrent,
  keywordRamPage,
  KEYWORD_BY_KEY,
  KEYWORD_BY_TIME,
  keywordRead,
  readKeywordOwnedSources,
  readKeywordSources,
  type KeywordDoc,
  keywordStores,
  openKeywordGate,
  setKeywordEnabled,
} from './db/cacheStoreKeywords';
import type { IEvent, Room } from 'matrix-js-sdk';
import { isCacheWritable, reportCacheWriteError } from './cacheHealth';
import { isRecord } from '../../lib/isRecord';
import { describeRawEventRevision, mergeRawEventRevisions } from '../../matrix/eventRevision';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  openCacheStore,
  readSessionTotalCachedBytes,
  type CacheStoreWriteLease,
} from './db/cacheStoreDb';
import { enqueueCacheWork } from './db/cacheScheduler';
import { requestResult, transactionComplete } from './db/cacheStorePages';
import { loadKnownRedactedRelationEventIds } from './db/cacheStoreRedactions';
import { recallRawEvidence } from './recallEvidence';
import { recallTargetKey, type KeywordEntry, type KeywordRoom } from './keywordEntries';
export { discardRecallRoom, readRecallMembershipLoss, readRecallMembershipLosses };
import { isEncryptedRoom } from './db/cacheStoreEncryption';
import { maybeScheduleEvictionCheck } from './db/cacheEviction';
import { adjustRecallBytes } from './db/cacheStoreLedger';
import {
  buildSummaryCacheKey,
  getCacheStoreByteBudget,
  KEYWORD_DIRTY,
  KEYWORD_DOCS,
  KEYWORD_LINKS,
  KEYWORD_STATE,
  THREAD_SUMMARIES_STORE,
  type CachedThreadSummaryRecord,
  RECALL_VECTORS_STORE,
  RECALL_ENCRYPTION_SCOPE,
  recallMembershipKey,
  META_STORE,
  EMBEDDED_EVENTS_STORE,
  EMBED_REPLACEMENT,
  PRE_V10_ROWS_KEY,
  standaloneReplacementKey,
  EVENTS_STORE,
  EVENTS_BY_ROOM_EVENT_INDEX,
  ROOM_LEDGER_STORE,
  buildMetaKey,
  buildRedactedRelationMetaKey,
  roomPrefixRange,
  type CachedMetaRecord,
  type CachedEventRecord,
} from './db/cacheStoreSchema';

import {
  discardRecallRoom,
  readRecallMembershipLoss,
  readRecallMembershipLosses,
  openRecallVectorStore,
  enqueueRecallVectorWork,
  recallVectorCost,
  recallVectorRoomRange,
  type CachedRecallVector,
} from './db/cacheStoreRecall';
import {
  HISTORY_CACHE_CHANNEL,
  setHistoryCacheChangePublisher,
  type HistoryCacheChange,
  type HistoryCacheChangeListener,
} from './historyCacheChanges';

const listeners = new Map<string, Set<HistoryCacheChangeListener>>();
let channel: BroadcastChannel | undefined;
const deliver = (sessionId: string, change: HistoryCacheChange) =>
  listeners.get(sessionId)?.forEach((listener) => {
    try {
      listener(change);
    } catch {
      /* Optional readers cannot interrupt the committed write. */
    }
  });

export const subscribeHistoryCacheChanges = (
  sessionId: string,
  listener: HistoryCacheChangeListener
) => {
  const group = listeners.get(sessionId) ?? new Set();
  group.add(listener);
  listeners.set(sessionId, group);
  const safeIds = (value: unknown) =>
    Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : undefined;
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(HISTORY_CACHE_CHANNEL);
    } catch {
      /* Local reads remain available. */
    }
    if (channel)
      channel.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (
          isRecord(data) &&
          typeof data.sessionId === 'string' &&
          typeof data.roomId === 'string' &&
          (data.ids === null ||
            (Array.isArray(data.ids) && data.ids.every((id) => typeof id === 'string')))
        )
          deliver(data.sessionId, {
            roomId: data.roomId,
            ids: data.ids,
            removed: safeIds(data.removed),
            coverageChanged: data.coverageChanged === true,
            plaintextScrub: data.plaintextScrub === true,
            membershipLost:
              typeof data.membershipLost === 'boolean' ? data.membershipLost : undefined,
          });
      };
  }
  return () => {
    group.delete(listener);
    if (!group.size) listeners.delete(sessionId);
    if (!listeners.size) {
      channel?.close();
      channel = undefined;
    }
  };
};

setHistoryCacheChangePublisher((message) => {
  deliver(message.sessionId, message);
  if (!channel) return false;
  channel.postMessage(message);
  return true;
});

export type { CachedRecallVector };

export const enqueueRecallHistoryScan = <T>(sessionId: string, read: () => Promise<T>) =>
  enqueueCacheWork(sessionId, 'background', read);

export async function readCachedRedactedEventIds(
  sessionId: string,
  roomId: string,
  ids: readonly string[]
) {
  if (!ids.length) return new Set<string>();
  const db = await openCacheStore(sessionId, false);
  if (!db) throw new Error('History cache unavailable');
  const meta = db.transaction(META_STORE).objectStore(META_STORE);
  return new Promise<ReadonlySet<string>>((resolve, reject) =>
    loadKnownRedactedRelationEventIds(meta, roomId, new Set(ids), new Set(), resolve, reject)
  );
}

const legacyFills = new Map<string, Promise<void>>();
const LEGACY_REPLACEMENT_BATCH = 256;

/** List older replacement rows once, without delaying the schema upgrade. */
async function listLegacyReplacements(db: IDBDatabase, sessionId: string, roomId: string) {
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  const listed = [roomId, '__replacements'];
  const lookup = db.transaction(EMBEDDED_EVENTS_STORE).objectStore(EMBEDDED_EVENTS_STORE);
  const [legacy, ready] = await Promise.all([
    requestResult(lookup.getKey(PRE_V10_ROWS_KEY)),
    requestResult(lookup.getKey(listed)),
  ]);
  if (!legacy || ready) return;
  type Position = { key: IDBValidKey; primaryKey: IDBValidKey };
  let after: Position | undefined;
  do {
    // eslint-disable-next-line no-await-in-loop
    after = await enqueueCacheWork(sessionId, 'background', async () => {
      if (!isCacheStoreWriteLeaseCurrent(lease)) throw new Error('History cache changed');
      const txn = db.transaction([EMBEDDED_EVENTS_STORE, EVENTS_STORE], 'readwrite');
      const embedded = txn.objectStore(EMBEDDED_EVENTS_STORE);
      const range = IDBKeyRange.bound(after?.key ?? [roomId], [roomId, []]);
      const scan = txn
        .objectStore(EVENTS_STORE)
        .index(EVENTS_BY_ROOM_EVENT_INDEX)
        .openCursor(range);
      let next: Position | undefined;
      let count = 0;
      scan.onsuccess = () => {
        const cursor = scan.result;
        if (!cursor) {
          if (isCacheStoreWriteLeaseCurrent(lease)) embedded.put(1, listed);
          return;
        }
        // A room/event index key can have more than one scope's row.
        if (after && indexedDB.cmp(cursor.key, after.key) === 0) {
          const order = indexedDB.cmp(cursor.primaryKey, after.primaryKey);
          if (order < 0) return cursor.continuePrimaryKey(after.key, after.primaryKey);
          if (order === 0) return cursor.continue();
        }
        const key = standaloneReplacementKey(roomId, (cursor.value as CachedEventRecord).rawEvent);
        if (key) embedded.put(1, key);
        if (++count === LEGACY_REPLACEMENT_BATCH)
          next = { key: cursor.key, primaryKey: cursor.primaryKey };
        else cursor.continue();
      };
      await transactionComplete(txn).catch((error: DOMException | null) => {
        if (!error || scan.error?.name === error.name) throw error;
        reportCacheWriteError('recall.legacyReplacements', error);
        next = undefined;
      });
      return next;
    });
  } while (after);
}

/** Only this target's candidate keys, newest first. The rows still need validation. */
export async function* readRecallReplacementPages(sessionId: string, roomId: string, id: string) {
  const db = await openCacheStore(sessionId, false);
  if (!db) throw new Error('History cache unavailable');
  const fillKey = `${sessionId}\n${roomId}`;
  let fill = legacyFills.get(fillKey);
  if (!fill && isCacheWritable()) {
    fill = listLegacyReplacements(db, sessionId, roomId).finally(() => legacyFills.delete(fillKey));
    legacyFills.set(fillKey, fill);
  }
  await fill;
  const prefix = [roomId, id, EMBED_REPLACEMENT];
  let before: IDBValidKey = [...prefix, []];
  while (true) {
    const page: [string, string, number, number, string][] = [];
    // eslint-disable-next-line no-await-in-loop
    await enqueueCacheWork(
      sessionId,
      'interactive',
      () =>
        new Promise<void>((resolve, reject) => {
          const transaction = db.transaction(EMBEDDED_EVENTS_STORE);
          const request = transaction
            .objectStore(EMBEDDED_EVENTS_STORE)
            .openKeyCursor(IDBKeyRange.bound(prefix, before, true, true), 'prev');
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor || page.length === 32) return;
            page.push(cursor.key as (typeof page)[number]);
            cursor.continue();
          };
          transaction.oncomplete = () => resolve();
          transaction.onabort = () =>
            reject(transaction.error ?? new Error('History read aborted'));
        })
    );
    if (page.length) yield page;
    if (page.length < 32) return;
    before = page[page.length - 1]!;
  }
}

/** Ranking pages by room; indexing can check exact passage keys in one bounded transaction. */
export async function readRecallVectorBlock(
  sessionId: string,
  requested: string | readonly (readonly [roomId: string, key: string])[],
  after?: string
) {
  const db = await openRecallVectorStore(sessionId);
  return enqueueRecallVectorWork(
    sessionId,
    () => readRecallVectorBlockTxn(db, requested, after),
    typeof requested === 'string' ? 'interactive' : 'background'
  );
}

const readRecallVectorBlockTxn = (
  db: IDBDatabase,
  requested: string | readonly (readonly [roomId: string, key: string])[],
  after?: string
) =>
  new Promise<{ rows: CachedRecallVector[]; next?: string }>((resolve, reject) => {
    const transaction = db.transaction(RECALL_VECTORS_STORE);
    const store = transaction.objectStore(RECALL_VECTORS_STORE);
    const rows: CachedRecallVector[] = [];
    let bytes = 0;
    let next: string | undefined;
    const rowValue = (value: CachedRecallVector & { sources?: string[][] }) => {
      const { sources: _sources, ...row } = value;
      return row;
    };
    transaction.oncomplete = () => resolve({ rows, next });
    transaction.onabort = () => reject(transaction.error);
    if (typeof requested !== 'string') {
      for (const key of requested) {
        const get = store.get([...key]);
        get.onsuccess = () => {
          if (get.result) rows.push(rowValue(get.result));
        };
      }
      return;
    }
    const cursorRequest = store.openCursor(recallVectorRoomRange(requested, after));
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      const row = rowValue(cursor.value);
      bytes += recallVectorCost(row);
      if (rows.length && (rows.length >= 4000 || bytes > 4 * 1024 * 1024)) {
        next = rows.at(-1)?.key;
        return;
      }
      rows.push(row);
      cursor.continue();
    };
  });

export async function writeRecallVectors(
  sessionId: string,
  roomId: string,
  lease: CacheStoreWriteLease,
  evidence: ReadonlyMap<string, string>,
  rows: CachedRecallVector[],
  authorize: () => boolean
) {
  const current = () =>
    isCacheWritable() &&
    authorize() &&
    isCacheStoreWriteLeaseCurrent(lease) &&
    !isEncryptedRoom(sessionId, roomId);
  if (
    !rows.length ||
    !evidence.size ||
    lease.sessionId !== sessionId ||
    lease.roomId !== roomId ||
    !current() ||
    rows.some((row) => row.roomId !== roomId)
  )
    return false;
  const db = await openRecallVectorStore(sessionId);
  const changed = await enqueueRecallVectorWork(sessionId, () =>
    current() ? writeRecallVectorsTxn(db, roomId, evidence, rows, current) : Promise.resolve(false)
  );
  if (changed) maybeScheduleEvictionCheck(sessionId);
  return changed;
}

const writeRecallVectorsTxn = (
  db: IDBDatabase,
  roomId: string,
  evidence: ReadonlyMap<string, string>,
  rows: CachedRecallVector[],
  current: () => boolean
) =>
  new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction(
      [RECALL_VECTORS_STORE, EVENTS_STORE, META_STORE, ROOM_LEDGER_STORE],
      'readwrite'
    );
    const store = transaction.objectStore(RECALL_VECTORS_STORE);
    const meta = transaction.objectStore(META_STORE);
    const events = transaction.objectStore(EVENTS_STORE).index(EVENTS_BY_ROOM_EVENT_INDEX);
    const requests = [...evidence].map(([id, proof]) => ({
      proof,
      copies: events.getAll([roomId, id]),
      root: meta.get(buildMetaKey(roomId, id)),
      removed: meta.getKey(buildRedactedRelationMetaKey(roomId, id)),
    }));
    const encryption = meta.getKey(buildMetaKey(roomId, RECALL_ENCRYPTION_SCOPE));
    const left = meta.getKey(recallMembershipKey(roomId));
    let remaining = requests.length + 2;
    let accepted = false;
    const verify = () => {
      if (--remaining || encryption.result !== undefined || left.result !== undefined || !current())
        return;
      if (
        !requests.every(({ proof, copies, root, removed }) => {
          if (removed.result !== undefined) return false;
          const raw = (copies.result as CachedEventRecord[]).reduce<Partial<IEvent> | undefined>(
            (raw, copy) => mergeRawEventRevisions(raw, copy.rawEvent),
            (root.result as CachedMetaRecord | undefined)?.rootEvent
          );
          const revision = describeRawEventRevision(raw ?? {});
          if (revision.replacement) {
            const removedEdit = meta.getKey(
              buildRedactedRelationMetaKey(roomId, revision.replacement.eventId)
            );
            removedEdit.onsuccess = () => {
              if (removedEdit.result !== undefined) transaction.abort();
            };
          }
          return recallRawEvidence(raw) === proof;
        })
      )
        return;
      let waiting = rows.length;
      let delta = 0;
      for (const row of rows) {
        const get = store.get([roomId, row.key]);
        get.onsuccess = () => {
          if (!current()) {
            transaction.abort();
            return;
          }
          const old = get.result as CachedRecallVector | undefined;
          delta += recallVectorCost(row) - (old ? recallVectorCost(old) : 0);
          store.put({ ...row, sources: row.sourceIds.map((id) => [roomId, id]) });
          if (--waiting === 0) {
            adjustRecallBytes(transaction, roomId, delta);
            accepted = true;
          }
        };
      }
    };
    // Requests are issued in order. Each final getKey follows the two reads it guards.
    encryption.onsuccess = verify;
    left.onsuccess = verify;
    requests.forEach(({ removed }) => {
      removed.onsuccess = verify;
    });
    transaction.oncomplete = () => resolve(accepted && current());
    transaction.onabort = () => {
      // An intentional stale-proof abort is not a failure of vector storage.
      if (transaction.error) reject(transaction.error);
      else resolve(false);
    };
  });

/** Opens optional derivatives through the source cache owner, never repairing/deleting history. */
export async function openRecallKeywordHistory(
  sessionId: string,
  authorize = () => true,
  consent: () => boolean | string | undefined = () => false
) {
  const lease = captureCacheStoreWriteLease(sessionId);
  const expected = consent();
  const current = () =>
    isCacheStoreWriteLeaseCurrent(lease) && authorize() && consent() === expected;
  if (expected === undefined || !current()) return undefined;
  const db = await openCacheStore(sessionId, false);
  if (!db || !keywordStores(db).length || !current()) return undefined;
  const gate = await openKeywordGate(db, expected, current);
  return gate && current() ? new RecallKeywordHistoryAccess(db, gate) : undefined;
}

export async function eraseRecallKeywords(sessionId: string, current: () => boolean) {
  if (!current()) return;
  const db = await openCacheStore(sessionId, false);
  if (db && current()) await setKeywordEnabled(db, false, current);
}

/** A missing room or stripped state does not prove that plaintext may be retained. */
export const isConfirmedPlaintextRoom = (room: Room | null | undefined) => {
  if (!room || room.hasEncryptionStateEvent() || room.getMyMembership() !== 'join') return false;
  const creation = room.currentState?.getStateEvents('m.room.create', '');
  return !!creation?.getId() && !creation.status && creation.getRoomId() === room.roomId;
};

export function createRecallKeywordSpaceReader(sessionId: string) {
  let space: { bytes: number; budget: number; until: number } | undefined;
  return async () => {
    if (!isCacheWritable()) return undefined;
    const budget = getCacheStoreByteBudget();
    if (space?.budget === budget && Date.now() < space.until) return space;
    const used = await readSessionTotalCachedBytes(sessionId);
    return (space = { budget, bytes: Math.floor(budget * 0.95) - used, until: Date.now() + 5000 });
  };
}

export type KeywordTimeCursor = [number, string, number];

/** Main-thread access to durable history without exposing the cache connection. */
export class RecallKeywordHistoryAccess {
  readonly #db: IDBDatabase;
  readonly gate: string;

  constructor(db: IDBDatabase, gate: string) {
    this.#db = db;
    this.gate = gate;
  }

  get name() {
    return this.#db.name;
  }

  beginRoom(roomId: string, signature: string, confirmed: () => boolean, trust: string[]) {
    return beginKeywordRoom(this.#db, this.gate, roomId, signature, confirmed, trust);
  }

  async roomWork(roomId: string, limit: number) {
    const txn = this.#db.transaction([KEYWORD_STATE, KEYWORD_DIRTY]);
    const [state, dirty, currentGate] = await Promise.all([
      getKeywordRoom(txn, roomId),
      keywordDirtyPage(txn, roomId, limit),
      keywordGateCurrent(txn, this.gate),
    ]);
    return [currentGate ? state : undefined, currentGate ? dirty : []] as const;
  }

  async ramPage(basis: KeywordRoom, after: [number, string?], limit: number) {
    const txn = this.#db.transaction([KEYWORD_STATE, KEYWORD_LINKS]);
    const [state, gate, page] = await Promise.all([
      getKeywordRoom(txn, basis.roomId),
      keywordGateCurrent(txn, this.gate),
      keywordRamPage(txn, basis, after, limit),
    ]);
    return gate && state?.epoch === basis.epoch && state.revision === basis.revision
      ? page
      : undefined;
  }

  dirtyPage(roomId: string, limit: number, after: string) {
    return keywordDirtyPage(this.#db.transaction(KEYWORD_DIRTY), roomId, limit, after);
  }

  async ownedSources(roomId: string, targets: string[]) {
    if (!targets.length) return [];
    const txn = this.#db.transaction([KEYWORD_LINKS, EMBEDDED_EVENTS_STORE]);
    const embedded = txn.objectStore(EMBEDDED_EVENTS_STORE);
    // The source write can discover a standalone edit before its keyword receipt exists.
    const [links, replacements] = await Promise.all([
      readKeywordOwnedSources(txn, roomId, targets),
      Promise.all(
        targets.map((target) => {
          const prefix = [roomId, target, EMBED_REPLACEMENT];
          const range = IDBKeyRange.bound(prefix, [...prefix, []], true, true);
          return requestResult(embedded.getAllKeys(range));
        })
      ),
    ]);
    return links.flatMap((rows, index) => {
      const owner = targets[index]!;
      const seen = new Set(rows.filter(({ relation }) => relation === 'edit').map(({ id }) => id));
      for (const key of replacements[index]!) {
        const id = (key as IDBValidKey[])[4];
        if (typeof id !== 'string' || seen.has(id)) continue;
        seen.add(id);
        rows.push({ id, owner, relation: 'edit' });
      }
      return rows;
    });
  }

  async reconcileSources(roomId: string, needed: string[], ids: string[]) {
    const txn = this.#db.transaction([KEYWORD_LINKS, KEYWORD_DIRTY]);
    const [rows, queued] = await Promise.all([
      readKeywordSources(txn, roomId, needed),
      Promise.all(
        ids.map((id) => requestResult(txn.objectStore(KEYWORD_DIRTY).getKey([roomId, id])))
      ),
    ]);
    const receipts = new Map(rows.flatMap((row) => (row ? [[row.id, row] as const] : [])));
    return { receipts, queued };
  }

  async sourcePage(roomId: string, after: string | undefined, limit: number) {
    const txn = this.#db.transaction([EVENTS_STORE, META_STORE]);
    const index = txn.objectStore(EVENTS_STORE).index(EVENTS_BY_ROOM_EVENT_INDEX);
    const rows = index.openKeyCursor(roomPrefixRange(roomId, after), 'nextunique');
    // Some downloaded thread roots exist only in the thread's meta row.
    const prefix = buildMetaKey(roomId, '$');
    const lower = after === undefined ? prefix : buildMetaKey(roomId, after);
    const upper = buildMetaKey(roomId, '%');
    const roots =
      lower < upper
        ? txn
            .objectStore(META_STORE)
            .openKeyCursor(
              IDBKeyRange.bound(
                lower < prefix ? prefix : lower,
                upper,
                after !== undefined && lower >= prefix,
                true
              )
            )
        : undefined;
    function read(cursor: IDBRequest<IDBCursor | null>, eventId: (key: IDBValidKey) => string) {
      return new Promise<string[]>((resolve, reject) => {
        const ids: string[] = [];
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row || ids.length > limit) {
            resolve(ids);
            return;
          }
          ids.push(eventId(row.key));
          row.continue();
        };
        cursor.onerror = () => reject(cursor.error);
      });
    }
    const [eventIds, rootIds] = await Promise.all([
      read(rows, (key) => (key as [string, string])[1]),
      roots ? read(roots, (key) => String(key).slice(prefix.length - 1)) : [],
    ]);
    const all = [...new Set([...eventIds, ...rootIds])].sort();
    const ids = all.slice(0, limit);
    return { ids, next: all.length > limit ? ids.at(-1)! : null };
  }

  async titleHints(roomId: string, ids: string[]) {
    const txn = this.#db.transaction(THREAD_SUMMARIES_STORE);
    const store = txn.objectStore(THREAD_SUMMARIES_STORE);
    const rows = await Promise.all(
      ids.map(async (id) => {
        const row = await keywordRead<CachedThreadSummaryRecord>(
          store,
          buildSummaryCacheKey(roomId, id)
        );
        return [id, row] as const;
      })
    );
    return new Map(rows.flatMap(([id, row]) => (row ? [[id, row] as const] : [])));
  }

  async hydrateWinners(
    rooms: ReadonlyMap<string, string>,
    keys: string[],
    getMemory: (key: string) => KeywordEntry | undefined,
    context: boolean
  ) {
    const txn = this.#db.transaction([KEYWORD_DOCS, KEYWORD_STATE]);
    const done = transactionComplete(txn);
    void done.catch(() => undefined);
    const currentGate = await keywordGateCurrent(txn, this.gate);
    const docs = txn.objectStore(KEYWORD_DOCS).index(KEYWORD_BY_KEY);
    const checked = new Map<string, Promise<boolean>>();
    const read = async (key: string) => {
      const memory = getMemory(key);
      if (memory) return memory;
      const [, room] = JSON.parse(key) as [string, string];
      const epoch = rooms.get(room);
      if (!currentGate || !epoch) return undefined;
      let valid = checked.get(room);
      if (!valid) {
        valid = getKeywordRoom(txn, room).then((state) => state?.epoch === epoch);
        checked.set(room, valid);
      }
      return (await valid) ? (await keywordRead<KeywordDoc>(docs, [room, key]))?.entry : undefined;
    };
    const out = new Map<string, KeywordEntry>();
    const add = async (keys: Iterable<string>) => {
      await Promise.all(
        [...keys].map(async (key) => {
          const entry = await read(key);
          if (entry) out.set(key, entry);
        })
      );
    };
    await add(keys);
    if (context) {
      const roots = new Set<string>();
      for (const { kind, roomId, threadRootId, eventId } of out.values())
        if (kind === 'message') {
          const root = threadRootId ?? eventId;
          roots.add(recallTargetKey('title', roomId, root));
          if (root !== eventId) roots.add(recallTargetKey('message', roomId, root));
        }
      await add([...roots].filter((key) => !out.has(key)));
    }
    await done;
    return out;
  }

  /** Newest candidates are consumed in small pages; a cache entry is not provider consent. */
  async newestEntries(
    rooms: ReadonlyMap<string, string>,
    limit: number,
    before?: KeywordTimeCursor
  ) {
    const txn = this.#db.transaction([KEYWORD_DOCS, KEYWORD_STATE]);
    const done = transactionComplete(txn);
    void done.catch(() => undefined);
    if (!(await keywordGateCurrent(txn, this.gate))) {
      await done;
      return { entries: [], next: undefined };
    }
    const index = txn.objectStore(KEYWORD_DOCS).index(KEYWORD_BY_TIME);
    const entries: KeywordEntry[] = [];
    let next: KeywordTimeCursor | undefined;
    const request = index.openCursor(
      before ? IDBKeyRange.upperBound(before, true) : undefined,
      'prev'
    );
    const valid = new Map<string, boolean>();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const key = cursor.key as KeywordTimeCursor;
      const room = key[1];
      const expected = rooms.get(room);
      const accept = (allowed: boolean) => {
        if (allowed) entries.push((cursor.value as KeywordDoc).entry);
        if (entries.length >= limit) next = key;
        else cursor.continue();
      };
      if (!expected) return cursor.continue();
      const known = valid.get(room);
      if (known !== undefined) return accept(known);
      const state = txn.objectStore(KEYWORD_STATE).get(room);
      state.onsuccess = () => {
        const allowed = (state.result as { epoch?: string } | undefined)?.epoch === expected;
        valid.set(room, allowed);
        accept(allowed);
      };
    };
    await done;
    return { entries, next };
  }
}
