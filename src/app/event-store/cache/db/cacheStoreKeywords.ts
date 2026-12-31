import type { IEvent } from 'matrix-js-sdk';
import { randomUuid } from '../../../lib/randomUuid';
import { getSameSenderBundledEdit } from '../../../matrix/rawEditEvent';
import { mergeRawEventRevisions, type ReplacementRevision } from '../../../matrix/rawEventRevision';
import { adjustRecallBytes } from './cacheStoreLedger';
import { requestResult, transactionComplete } from './cacheStorePages';
import { recallRawEvidence } from './cacheStoreRecallEvidence';
import {
  buildMetaKey,
  buildRedactedRelationMetaKey,
  EVENTS_BY_ROOM_EVENT_INDEX,
  EVENTS_STORE,
  KEYWORD_DIRTY,
  KEYWORD_DOCS,
  KEYWORD_LINKS,
  KEYWORD_POS,
  KEYWORD_POST,
  KEYWORD_SHARDS,
  KEYWORD_STATE,
  KEYWORD_STORES,
  META_STORE,
  ROOM_LEDGER_STORE,
  RECALL_ENCRYPTION_SCOPE,
  type CachedEventRecord,
  type CachedMetaRecord,
} from './cacheStoreSchema';
import {
  encodePosting,
  keywordRoutes,
  keywordTitle,
  KEYWORD_SHARD_SIZE,
  KEYWORD_TITLE,
  postingSlots,
  updatePositions,
  type KeywordPositions,
  type KeywordPosting,
  type PositionChange,
} from './keywordCodec';

export type KeywordEntry = {
  key: string;
  kind: 'message' | 'title';
  roomId: string;
  eventId: string;
  threadRootId?: string;
  sender: string;
  timestamp: number;
  sourceIds: string[];
  revision: string;
  encrypted: boolean;
  text: string;
  stamp: string;
  evidenceStamp?: string;
};
export type KeywordText = { folded: string; offsets: number[]; starts: number[] };
export type KeywordDoc = KeywordText & { entry: KeywordEntry; slot: number; sources: string[][] };
export type KeywordPut = KeywordText & { entry: KeywordEntry; proof: Map<string, string> };
export type KeywordRoom = {
  roomId: string;
  epoch: string;
  revision: number;
  signature: string;
  cursor?: string | null;
  next: number;
  count: number;
  titles: number;
  bytes: number;
};
export type KeywordShard = { times: Float64Array; flags: Uint8Array };
export type KeywordSource = {
  id: string;
  stamp?: string;
  bundle?: ReplacementRevision & { stamp: string };
  owner?: string;
  relation?: 'notice' | 'edit';
  summary?: string;
};
export type KeywordSourceWrite = KeywordSource & { proof?: string };
type StoredSource = KeywordSource & { ownerKey?: string[] };
export type KeywordDirty = { id: string; title?: number; message?: number };
type KeywordGate = { epoch: string; enabled: boolean };
const GATE = '';
export const KEYWORD_BY_KEY = 'by_key';
export const KEYWORD_BY_TIME = 'by_time';
const SOURCES = 'sources';
const OWNER = 'owner';

export function createKeywordStores(db: IDBDatabase) {
  if (db.objectStoreNames.contains(KEYWORD_STATE)) return;
  KEYWORD_STORES.forEach((name) => {
    const store = db.createObjectStore(name);
    if (name === KEYWORD_DOCS) {
      store.createIndex(KEYWORD_BY_KEY, ['entry.roomId', 'entry.key'], { unique: true });
      store.createIndex(KEYWORD_BY_TIME, ['entry.timestamp', 'entry.roomId', 'slot']);
      store.createIndex(SOURCES, 'sources', { multiEntry: true });
    } else if (name === KEYWORD_LINKS) {
      store.createIndex(OWNER, 'ownerKey');
    }
  });
}
export const presentKeywordStores = (db: IDBDatabase) =>
  KEYWORD_STORES.filter((name) => db.objectStoreNames.contains(name));
export const keywordStores = (db: IDBDatabase) =>
  KEYWORD_STORES.every((name) => db.objectStoreNames.contains(name)) ? KEYWORD_STORES : [];
export const keywordRoomRange = (roomId: string) => IDBKeyRange.bound([roomId], [roomId, []]);
export const keywordRead = <T>(store: IDBObjectStore | IDBIndex, key: IDBValidKey) =>
  requestResult(store.get(key)) as Promise<T | undefined>;
export const getKeywordRoom = (txn: IDBTransaction, roomId: string) =>
  keywordRead<KeywordRoom>(txn.objectStore(KEYWORD_STATE), roomId);
const getGate = (txn: IDBTransaction) =>
  keywordRead<KeywordGate>(txn.objectStore(KEYWORD_STATE), GATE);

export const keywordGateCurrent = async (txn: IDBTransaction, epoch: string) => {
  const gate = await getGate(txn);
  return gate?.enabled && gate.epoch === epoch;
};

function eraseRoom(txn: IDBTransaction, roomId: string) {
  for (const name of KEYWORD_STORES)
    if (txn.objectStoreNames.contains(name))
      txn.objectStore(name).delete(name === KEYWORD_STATE ? roomId : keywordRoomRange(roomId));
}

export async function openKeywordGate(db: IDBDatabase): Promise<string | undefined> {
  const txn = db.transaction(KEYWORD_STATE, 'readwrite');
  const done = transactionComplete(txn);
  const previous = await getGate(txn);
  const gate = previous ?? { epoch: randomUuid(), enabled: true };
  if (!previous) txn.objectStore(KEYWORD_STATE).put(gate, GATE);
  await done;
  return gate.enabled ? gate.epoch : undefined;
}

export async function setKeywordEnabled(db: IDBDatabase, enabled: boolean, current = () => true) {
  const stores = presentKeywordStores(db);
  if (!stores.length || (enabled && stores.length !== KEYWORD_STORES.length)) return;
  const txn = db.transaction([...stores, ROOM_LEDGER_STORE], 'readwrite');
  const done = transactionComplete(txn);
  void done.catch(() => undefined);
  const hasState = stores.includes(KEYWORD_STATE);
  const previous = hasState ? await getGate(txn) : undefined;
  if (!current()) {
    await done;
    return;
  }
  if (!enabled) {
    const states = hasState
      ? ((await requestResult(txn.objectStore(KEYWORD_STATE).getAll())) as Array<
          KeywordRoom | KeywordGate
        >)
      : [];
    if (!current()) {
      await done;
      return;
    }
    states.forEach((state) => {
      if ('roomId' in state) adjustRecallBytes(txn, state.roomId, -state.bytes);
    });
    stores.forEach((name) => txn.objectStore(name).clear());
  }
  if (hasState && (!enabled || previous?.enabled !== enabled))
    txn.objectStore(KEYWORD_STATE).put({ epoch: randomUuid(), enabled }, GATE);
  await done;
}

/** Live SDK confirmation is mandatory, even when a compatible manifest exists. */
export async function beginKeywordRoom(
  db: IDBDatabase,
  gate: string,
  roomId: string,
  signature: string,
  confirmed: () => boolean
) {
  if (!confirmed()) return undefined;
  const txn = db.transaction([...KEYWORD_STORES, META_STORE, ROOM_LEDGER_STORE], 'readwrite');
  const done = transactionComplete(txn);
  const [previous, setting, encrypted] = await Promise.all([
    getKeywordRoom(txn, roomId),
    getGate(txn),
    requestResult(
      txn.objectStore(META_STORE).getKey(buildMetaKey(roomId, RECALL_ENCRYPTION_SCOPE))
    ),
  ]);
  let result: KeywordRoom | undefined;
  if (!encrypted && setting?.enabled && setting.epoch === gate && confirmed()) {
    if (previous?.signature === signature) result = previous;
    else {
      eraseRoom(txn, roomId);
      if (previous) adjustRecallBytes(txn, roomId, -previous.bytes);
      result = {
        roomId,
        epoch: randomUuid(),
        signature,
        revision: 0,
        next: 0,
        count: 0,
        titles: 0,
        bytes: 0,
      };
      txn.objectStore(KEYWORD_STATE).put(result, roomId);
    }
  }
  await done;
  return result;
}

export function clearKeywordRoomInTransaction(txn: IDBTransaction, roomId: string) {
  eraseRoom(txn, roomId);
}

export async function purgeKeywordRoomRows(
  txn: IDBTransaction,
  roomId: string,
  encrypted: boolean
) {
  const old = txn.objectStoreNames.contains(KEYWORD_STATE)
    ? await getKeywordRoom(txn, roomId)
    : undefined;
  eraseRoom(txn, roomId);
  if (encrypted)
    txn.objectStore(META_STORE).put({
      metaKey: buildMetaKey(roomId, RECALL_ENCRYPTION_SCOPE),
      roomId,
      scope: RECALL_ENCRYPTION_SCOPE,
      updatedAt: Date.now(),
    } satisfies CachedMetaRecord);
  return old?.bytes ?? 0;
}

export async function purgeKeywordRoom(db: IDBDatabase, roomId: string, encrypted = false) {
  const txn = db.transaction(
    [...presentKeywordStores(db), META_STORE, ROOM_LEDGER_STORE],
    'readwrite'
  );
  const done = transactionComplete(txn);
  void done.catch(() => undefined);
  adjustRecallBytes(txn, roomId, -(await purgeKeywordRoomRows(txn, roomId, encrypted)));
  await done;
}

export const keywordDirtyPage = (
  txn: IDBTransaction,
  roomId: string,
  limit: number,
  after?: string
) =>
  requestResult<KeywordDirty[]>(
    txn
      .objectStore(KEYWORD_DIRTY)
      .getAll(
        after === undefined
          ? keywordRoomRange(roomId)
          : IDBKeyRange.bound([roomId, after], [roomId, []], true),
        limit
      )
  );

export async function readKeywordSources(txn: IDBTransaction, roomId: string, ids: string[]) {
  const store = txn.objectStore(KEYWORD_LINKS);
  return Promise.all(ids.map((id) => keywordRead<KeywordSource>(store, [roomId, id])));
}
export function readKeywordOwnedSources(txn: IDBTransaction, roomId: string, ids: string[]) {
  const index = txn.objectStore(KEYWORD_LINKS).index(OWNER);
  return Promise.all(
    ids.map((id) => requestResult(index.getAll([roomId, id])) as Promise<KeywordSource[]>)
  );
}

const rowBytes = (route: string, row?: { byteLength: number } | number) =>
  row === undefined ? 0 : 72 + 2 * route.length + (typeof row === 'number' ? 8 : row.byteLength);
// Include both the stored row (including any owner index key) and its primary key.
const sourceRowBytes = (roomId: string, row?: StoredSource | KeywordDirty) =>
  row ? 72 + 2 * (roomId.length + row.id.length + JSON.stringify(row).length) : 0;
const docBytes = (doc: KeywordDoc) =>
  180 +
  2 * (JSON.stringify(doc.entry).length + doc.folded.length) +
  8 * (doc.offsets.length + doc.starts.length);

async function writeKeywordChanges(
  txn: IDBTransaction,
  state: KeywordRoom,
  changes: Array<{ old?: KeywordDoc; next?: KeywordDoc }>,
  trackPut?: (request: IDBRequest<IDBValidKey>) => void
) {
  const docs = txn.objectStore(KEYWORD_DOCS);
  const shards = txn.objectStore(KEYWORD_SHARDS);
  const post = txn.objectStore(KEYWORD_POST);
  const pos = txn.objectStore(KEYWORD_POS);
  const { roomId } = state;
  const put = (store: IDBObjectStore, value: unknown, key: IDBValidKey) => {
    const request = store.put(value, key);
    trackPut?.(request);
  };
  const shardChanges = new Map<number, Map<number, KeywordDoc | undefined>>();
  const postChanges = new Map<number, Map<string, Map<number, boolean>>>();
  const posChanges = new Map<number, Map<string, Map<number, PositionChange>>>();
  const set = <K, V>(map: Map<K, V>, key: K, create: () => V) => {
    let value = map.get(key);
    if (!value) {
      value = create();
      map.set(key, value);
    }
    return value;
  };
  for (const { old, next } of changes) {
    const slot = (old ?? next)!.slot;
    const shard = Math.floor(slot / KEYWORD_SHARD_SIZE);
    const local = slot % KEYWORD_SHARD_SIZE;
    const before = old && keywordRoutes(old.entry.key, old.folded);
    const after = next && keywordRoutes(next.entry.key, next.folded);
    set(shardChanges, shard, () => new Map()).set(local, next);
    for (const route of new Set([...(before?.post ?? []), ...(after?.post ?? [])])) {
      const had = before?.post.has(route) ?? false;
      const has = after?.post.has(route) ?? false;
      if (had !== has)
        set(
          set(postChanges, shard, () => new Map()),
          route,
          () => new Map()
        ).set(local, has);
    }
    for (const route of new Set([...(before?.pos.keys() ?? []), ...(after?.pos.keys() ?? [])])) {
      const from = before?.pos.get(route);
      const to = after?.pos.get(route) ?? [];
      if (!from || from.length !== to.length || from.some((ordinal, i) => ordinal !== to[i]))
        set(
          set(posChanges, shard, () => new Map()),
          route,
          () => new Map()
        ).set(local, { ordinals: to, delta: Number(to.length > 0) - Number(!!from) });
    }
    if (old) {
      state.count--;
      state.titles -= Number(keywordTitle(old.entry.key));
      state.bytes -= docBytes(old);
    }
    if (next) {
      state.count++;
      state.titles += Number(keywordTitle(next.entry.key));
      state.bytes += docBytes(next);
      put(docs, next, [roomId, slot]);
    } else docs.delete([roomId, slot]);
  }
  const writes: (() => Promise<void>)[] = [];
  for (const [shard, updates] of shardChanges)
    writes.push(async () => {
      const key = [roomId, shard];
      const before = await keywordRead<KeywordShard>(shards, key);
      const length = Math.max(
        before?.flags.length ?? 0,
        ...[...updates.keys()].map((slot) => slot + 1)
      );
      const times = new Float64Array(length);
      const flags = new Uint8Array(length);
      if (before) {
        times.set(before.times);
        flags.set(before.flags);
      }
      updates.forEach((doc, slot) => {
        times[slot] = doc?.entry.timestamp ?? 0;
        flags[slot] = doc ? (keywordTitle(doc.entry.key) ? KEYWORD_TITLE : 1) : 0;
      });
      const live = flags.some(Boolean);
      state.bytes += 9 * ((live ? length : 0) - (before?.flags.length ?? 0));
      if (live) put(shards, { times, flags } satisfies KeywordShard, key);
      else shards.delete(key);
    });
  for (const [shard, routes] of postChanges)
    for (const [route, updates] of routes)
      writes.push(async () => {
        const key = [roomId, shard, route];
        const previous = await keywordRead<KeywordPosting>(post, key);
        const slots = new Set(previous ? postingSlots(previous) : []);
        updates.forEach((present, slot) => {
          if (present) slots.add(slot);
          else slots.delete(slot);
        });
        const value = slots.size ? encodePosting(slots) : undefined;
        state.bytes += rowBytes(route, value) - rowBytes(route, previous);
        if (value) put(post, value, key);
        else post.delete(key);
      });
  for (const [shard, routes] of posChanges)
    for (const [route, updates] of routes)
      writes.push(async () => {
        const key = [roomId, shard, route];
        const previous = await keywordRead<KeywordPositions>(pos, key);
        const value = updatePositions(previous, updates);
        state.bytes += rowBytes(route, value) - rowBytes(route, previous);
        if (value !== undefined) put(pos, value, key);
        else pos.delete(key);
      });
  for (let offset = 0; offset < writes.length; offset += 128) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(writes.slice(offset, offset + 128).map((write) => write()));
  }
}

/** Source mutations retire old derivatives and journal their targets in the same transaction. */
export async function dirtyKeywordSources(
  txn: IDBTransaction,
  roomId: string,
  ids: ReadonlySet<string>,
  removed: ReadonlySet<string> = new Set()
) {
  const targets = new Set(ids);
  const result = (delta = 0) => ({ targets, delta });
  if (!ids.size || !KEYWORD_STORES.every((name) => txn.objectStoreNames.contains(name)))
    return result();
  const state = await getKeywordRoom(txn, roomId);
  if (!state) return result();
  const oldBytes = state.bytes;
  const docs = txn.objectStore(KEYWORD_DOCS).index(SOURCES);
  const dirty = txn.objectStore(KEYWORD_DIRTY);
  const links = txn.objectStore(KEYWORD_LINKS);
  const changes = new Map<number, KeywordDoc>();
  let batch = [...ids];
  while (batch.length) {
    // Owners can include a notice and its root. Each ID is visited once.
    // eslint-disable-next-line no-await-in-loop
    const rows = await Promise.all(
      batch.map(async (id) =>
        Promise.all([
          keywordRead<KeywordSource>(links, [roomId, id]),
          requestResult(docs.getAll([roomId, id])) as Promise<KeywordDoc[]>,
        ])
      )
    );
    batch = [];
    const add = (id: string) => {
      if (!targets.has(id)) {
        targets.add(id);
        batch.push(id);
      }
    };
    for (const [link, dependents] of rows) {
      if (link?.owner) add(link.owner);
      dependents.forEach((doc) => {
        changes.set(doc.slot, doc);
        add(doc.entry.eventId);
      });
    }
  }
  await Promise.all(
    [...removed].map(async (id) => {
      const key = [roomId, id];
      const previous = await keywordRead<StoredSource>(links, key);
      if (!previous) return;
      state.bytes -= sourceRowBytes(roomId, previous);
      links.delete(key);
    })
  );
  const retired = new Map<string, KeywordDirty>();
  changes.forEach((doc) => {
    const { eventId, kind } = doc.entry;
    const row = retired.get(eventId) ?? { id: eventId };
    row[kind] = doc.slot;
    retired.set(eventId, row);
  });
  const save = (write: () => IDBRequest<IDBValidKey>) =>
    new Promise<boolean>((resolve, reject) => {
      try {
        const request = write();
        request.onsuccess = () => resolve(true);
        request.onerror = (event) => {
          if (request.error?.name !== 'QuotaExceededError') {
            reject(request.error);
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          resolve(false);
        };
      } catch (error) {
        if (error instanceof DOMException && error.name === 'QuotaExceededError') resolve(false);
        else reject(error);
      }
    });
  // A quota failure in an optional posting rewrite must not abort the source write.
  // Finish the queued requests, then erase this room's derivatives before commit.
  const rewrites: Promise<boolean>[] = [];
  try {
    await writeKeywordChanges(
      txn,
      state,
      [...changes.values()].map((old) => ({ old })),
      (request) => {
        const write = save(() => request);
        void write.catch(() => undefined);
        rewrites.push(write);
      }
    );
  } catch (error) {
    if (txn.error) throw error;
    eraseRoom(txn, roomId);
    return result(-oldBytes);
  }
  state.revision++;
  const journaled = await Promise.all(
    [...targets].map(async (id) => {
      const next = retired.get(id);
      const key = [roomId, id];
      const previous = await keywordRead<KeywordDirty>(dirty, key);
      if (previous && !next) return true;
      const row = next ?? { id };
      state.bytes += sourceRowBytes(roomId, row) - sourceRowBytes(roomId, previous);
      return save(() => dirty.put(row, key));
    })
  );
  const kept =
    journaled.every(Boolean) &&
    (await Promise.all(rewrites)).every(Boolean) &&
    (await save(() => txn.objectStore(KEYWORD_STATE).put(state, roomId)));
  // A quota failure in the optional journal must never lose a source write.
  if (!kept) eraseRoom(txn, roomId);
  return result((kept ? state.bytes : 0) - oldBytes);
}

async function committedSources(txn: IDBTransaction, roomId: string, ids: ReadonlySet<string>) {
  const meta = txn.objectStore(META_STORE);
  const events = txn.objectStore(EVENTS_STORE).index(EVENTS_BY_ROOM_EVENT_INDEX);
  return new Map(
    await Promise.all(
      [...ids].map(async (id) => {
        const [copies, record, redacted] = await Promise.all([
          requestResult(events.getAll([roomId, id])) as Promise<CachedEventRecord[]>,
          keywordRead<CachedMetaRecord>(meta, buildMetaKey(roomId, id)),
          requestResult(meta.getKey(buildRedactedRelationMetaKey(roomId, id))),
        ]);
        const rows = [
          ...copies.map(({ rawEvent }) => rawEvent),
          ...(record?.rootEvent ? [record.rootEvent] : []),
        ];
        const unsafe = redacted !== undefined || rows.some((raw) => !recallRawEvidence(raw));
        const raw = rows.reduce<Partial<IEvent> | undefined>(
          (previous, row) => mergeRawEventRevisions(previous, row),
          undefined
        );
        return [id, { unsafe, raw }] as const;
      })
    )
  );
}

function verifiedKeywordPut(
  roomId: string,
  { entry, proof }: KeywordPut,
  committed: Awaited<ReturnType<typeof committedSources>>
) {
  return (
    !entry.encrypted &&
    entry.roomId === roomId &&
    entry.sourceIds.length > 0 &&
    entry.sourceIds.every((id) => {
      const source = committed.get(id)!;
      if (source.unsafe) return false;
      if (source.raw) return proof.get(id) === recallRawEvidence(source.raw);
      return (
        id === entry.revision &&
        entry.sourceIds.some((owner) => {
          const parent = committed.get(owner)?.raw;
          const bundle = parent && getSameSenderBundledEdit(parent);
          return bundle?.event_id === id && !!recallRawEvidence(bundle);
        })
      );
    })
  );
}

type KeywordPage = [
  db: IDBDatabase,
  gate: string,
  basis: KeywordRoom,
  dirtyIds: string[],
  puts: KeywordPut[],
  cursor?: string | null,
  sources?: KeywordSourceWrite[],
  removeKeys?: string[],
];
type CommittedKeywordPage = { state: KeywordRoom; admitted: string[] };

/** Compare-and-swap covers both the scan bookmark and every dirty acknowledgement. */
export function commitKeywordPage(...page: KeywordPage): Promise<CommittedKeywordPage | undefined>;
export function commitKeywordPage(
  ...page: [...KeywordPage, maxDelta?: number]
): Promise<CommittedKeywordPage | { parked: true } | undefined>;
export async function commitKeywordPage(
  ...[db, gate, basis, dirtyIds, puts, cursor, sources = [], removeKeys = [], maxDelta]: [
    ...KeywordPage,
    maxDelta?: number,
  ]
): Promise<CommittedKeywordPage | { parked: true } | undefined> {
  const txn = db.transaction(
    [...KEYWORD_STORES, META_STORE, EVENTS_STORE, ROOM_LEDGER_STORE],
    'readwrite'
  );
  const done = transactionComplete(txn);
  // A request rejection may precede the transaction's abort.
  void done.catch(() => undefined);
  const { roomId } = basis;
  const [state, setting] = await Promise.all([getKeywordRoom(txn, roomId), getGate(txn)]);
  if (
    !state ||
    state.epoch !== basis.epoch ||
    state.revision !== basis.revision ||
    !setting?.enabled ||
    setting.epoch !== gate
  ) {
    await done;
    return undefined;
  }
  const committed = await committedSources(
    txn,
    roomId,
    new Set([
      ...puts.flatMap(({ entry }) => entry.sourceIds),
      ...sources.flatMap(({ id, proof }) => (proof ? [id] : [])),
    ])
  );
  const accepted = puts.filter((put) => verifiedKeywordPut(roomId, put, committed));
  const byKey = txn.objectStore(KEYWORD_DOCS).index(KEYWORD_BY_KEY);
  const journal = txn.objectStore(KEYWORD_DIRTY);
  const keys = new Map(
    removeKeys.map((key) => [key, undefined] as [string, KeywordPut | undefined])
  );
  accepted.forEach((put) => keys.set(put.entry.key, put));
  const changes = await Promise.all(
    [...keys].map(async ([key, put]) => {
      const [old, queued] = await Promise.all([
        keywordRead<KeywordDoc>(byKey, [roomId, key]),
        put && keywordRead<KeywordDirty>(journal, [roomId, put.entry.eventId]),
      ]);
      if (!put) return { old };
      const { entry, folded, offsets, starts } = put;
      const slot = old?.slot ?? queued?.[entry.kind] ?? state.next++;
      return {
        old,
        next: {
          entry,
          folded,
          offsets,
          starts,
          slot,
          sources: entry.sourceIds.map((id) => [roomId, id]),
        },
      };
    })
  );
  const previousBytes = state.bytes;
  await writeKeywordChanges(
    txn,
    state,
    changes.filter(({ old, next }) => old || next)
  );
  const links = txn.objectStore(KEYWORD_LINKS);
  const nextLinks = new Map<string, StoredSource | undefined>(
    dirtyIds.map((id) => [id, undefined])
  );
  sources.forEach(({ proof, ...source }) => {
    const raw = committed.get(source.id);
    if (proof && (raw?.unsafe || proof !== recallRawEvidence(raw?.raw))) return;
    if (!proof && !source.summary) return;
    nextLinks.set(source.id, {
      ...source,
      ownerKey: source.owner ? [roomId, source.owner] : undefined,
    });
  });
  await Promise.all([
    ...[...nextLinks].map(async ([id, next]) => {
      const key = [roomId, id];
      const previous = await keywordRead<StoredSource>(links, key);
      state.bytes += sourceRowBytes(roomId, next) - sourceRowBytes(roomId, previous);
      if (next) links.put(next, key);
      else links.delete(key);
    }),
    ...[...new Set(dirtyIds)].map(async (id) => {
      const key = [roomId, id];
      const previous = await keywordRead<KeywordDirty>(journal, key);
      state.bytes -= sourceRowBytes(roomId, previous);
      journal.delete(key);
    }),
  ]);
  const delta = state.bytes - previousBytes;
  if (maxDelta !== undefined && delta > Math.max(0, maxDelta)) {
    // This transaction writes only derivatives. Retain the original bookmark, journal and receipts.
    txn.abort();
    await done.catch(() => undefined);
    return { parked: true };
  }
  if (cursor !== undefined) state.cursor = cursor;
  state.revision++;
  txn.objectStore(KEYWORD_STATE).put(state, roomId);
  adjustRecallBytes(txn, roomId, delta);
  await done;
  return { state, admitted: accepted.map(({ entry }) => entry.key) };
}
