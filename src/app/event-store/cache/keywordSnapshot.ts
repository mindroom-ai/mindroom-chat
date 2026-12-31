import {
  commitKeywordPage,
  getKeywordRoom,
  KEYWORD_BY_KEY,
  keywordGateCurrent,
  keywordRead,
  keywordStores,
  type KeywordDoc,
  type KeywordPut,
  type KeywordShard,
} from './db/cacheStoreKeywords';
import { requestResult, transactionComplete } from './db/cacheStorePages';
import {
  CACHE_STORE_DB_VERSION,
  KEYWORD_DOCS,
  KEYWORD_POS,
  KEYWORD_POST,
  KEYWORD_SHARDS,
  KEYWORD_STATE,
} from './db/cacheStoreSchema';
import type { KeywordRoom, KeywordSourceWrite } from './keywordEntries';
import type { KeywordPositions, KeywordPosting } from './keywordCodec';

export type KeywordTermKey = [room: string, block: number, word: string];
export type KeywordSlot = [room: string, id: number];

const upperPrefix = (prefix: string) => {
  for (let i = prefix.length - 1; i >= 0; i--)
    if (prefix.charCodeAt(i) < 65535)
      return prefix.slice(0, i) + String.fromCharCode(prefix.charCodeAt(i) + 1);
  throw new Error('Keyword prefix has no bound');
};

async function readPrefix<T>(
  store: IDBObjectStore,
  key: KeywordTermKey,
  count: number,
  after?: KeywordTermKey
) {
  const range = IDBKeyRange.bound(
    after ?? key,
    [key[0], key[1], upperPrefix(key[2])],
    !!after,
    true
  );
  const bulk: IDBObjectStore & {
    getAllRecords?: (options: {
      query: IDBKeyRange;
      count: number;
    }) => IDBRequest<{ key: IDBValidKey; value: unknown }[]>;
  } = store;
  if (bulk.getAllRecords) {
    const records = await requestResult(bulk.getAllRecords({ query: range, count }));
    return records.map(({ key, value }) => ({ key: key as KeywordTermKey, value: value as T }));
  }
  const [keys, rows] = await Promise.all([
    requestResult(store.getAllKeys(range, count)),
    requestResult(store.getAll(range, count)) as Promise<T[]>,
  ]);
  return keys.map((key, i) => ({ key: key as KeywordTermKey, value: rows[i]! }));
}

/** Worker-owned connection to existing keyword data, with no repair or migration. */
export class KeywordSnapshot {
  readonly #db: IDBDatabase;
  readonly #gate: string;

  constructor(db: IDBDatabase, gate: string) {
    this.#db = db;
    this.#gate = gate;
  }

  static open(name: string, gate: string, lost: () => void) {
    return new Promise<KeywordSnapshot | undefined>((resolve) => {
      const request = indexedDB.open(name, CACHE_STORE_DB_VERSION);
      let blocked = false;
      // The main cache owner alone may create, migrate or repair this database.
      request.onupgradeneeded = () => request.transaction?.abort();
      request.onerror = () => resolve(undefined);
      request.onblocked = () => {
        blocked = true;
        resolve(undefined);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked || !keywordStores(db).length) {
          db.close();
          resolve(undefined);
        } else {
          db.onclose = lost;
          db.onversionchange = lost;
          resolve(new KeywordSnapshot(db, gate));
        }
      };
    });
  }

  close() {
    this.#db.close();
  }

  commit(
    basis: KeywordRoom,
    dirty: string[],
    puts: KeywordPut[],
    cursor?: string | null,
    sources?: KeywordSourceWrite[],
    removeKeys?: string[],
    maxDelta?: number
  ) {
    return commitKeywordPage(
      this.#db,
      this.#gate,
      basis,
      dirty,
      puts,
      cursor,
      sources,
      removeKeys,
      maxDelta
    );
  }

  /** Keep manifests and bounded ranking reads in one consistent transaction. */
  async read(rooms: ReadonlyMap<string, string>) {
    const txn = this.#db.transaction([
      KEYWORD_STATE,
      KEYWORD_DOCS,
      KEYWORD_SHARDS,
      KEYWORD_POST,
      KEYWORD_POS,
    ]);
    const done = transactionComplete(txn);
    void done.catch(() => undefined);
    if (!(await keywordGateCurrent(txn, this.#gate))) return undefined;
    const docs = txn.objectStore(KEYWORD_DOCS);
    const post = txn.objectStore(KEYWORD_POST);
    const positions = txn.objectStore(KEYWORD_POS);
    const manifests = (
      await Promise.all(
        [...rooms].map(async ([room, epoch]) => {
          const state = await getKeywordRoom(txn, room);
          return state?.epoch === epoch ? state : undefined;
        })
      )
    ).filter((state) => state !== undefined);
    const shards = txn.objectStore(KEYWORD_SHARDS);
    const byKey = docs.index(KEYWORD_BY_KEY);
    return {
      done,
      manifests,
      slotForKey: (room: string, key: string) =>
        requestResult(byKey.getKey([room, key])) as Promise<KeywordSlot | undefined>,
      doc: (slot: KeywordSlot) => keywordRead<KeywordDoc>(docs, slot),
      shard: (slot: KeywordSlot) => keywordRead<KeywordShard>(shards, slot),
      posting: (key: KeywordTermKey) => keywordRead<KeywordPosting>(post, key),
      postingPrefix: (key: KeywordTermKey, count: number, after?: KeywordTermKey) =>
        readPrefix<KeywordPosting>(post, key, count, after),
      position: (key: KeywordTermKey) => keywordRead<KeywordPositions>(positions, key),
      positionPrefix: (key: KeywordTermKey, count: number) =>
        readPrefix<KeywordPositions>(positions, key, count),
    };
  }
}

export type KeywordSnapshotRead = NonNullable<Awaited<ReturnType<KeywordSnapshot['read']>>>;
