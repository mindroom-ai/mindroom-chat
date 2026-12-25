import type { IEvent } from 'matrix-js-sdk';
import {
  getSummaryLatestEvent,
  isOlderThanSummary,
  withNewestCachedReplies,
} from '../cachedThreadSummary';
import { collectRawRedactionTargets, mergeRawEventRevisions } from '../../../matrix/eventRevision';
import { getCachedPaginationToken } from '../eventCacheTokenUtils';
import { loadBatchRedactions } from './cacheStoreRedactions';
import { transactionComplete, yieldMacrotask } from './cacheStorePages';
import { enqueueCacheBackgroundWork } from './cacheScheduler';
import { openCacheStore } from './cacheStoreDb';
import {
  EVENTS_BY_SCOPE_TS_INDEX,
  EVENTS_BY_ROOM_EVENT_INDEX,
  EVENTS_STORE,
  MAX_EVENT_ID,
  MAX_EVENT_TS,
  META_STORE,
  ROOM_SCOPE,
  buildEventCacheKey,
  buildMetaKey,
  type CachedEventRecord,
  type CachedMetaRecord,
} from './cacheStoreSchema';
import {
  isOtherRoomEvent,
  normalizeExpectedReplyCount,
  type CachedRoomEvent,
  type CachedThreadEvent,
  type CursorAnchor,
} from './cacheStoreNormalize';
import { NO_EVENT_IDS } from './cacheStoreEventRows';

// ISSUE-207 P2.1: single-DB event storage. One scoped-cursor core drives
// both room-timeline and thread reads/writes; scope='' addresses the
// room-timeline slice, scope=threadId addresses a thread's slice. The
// legacy per-domain behaviors (skip local-echo in the room cursor; skip
// the root record in the thread cursor) are preserved.

const isRawLocalEchoEventId = (eventId: unknown): boolean =>
  typeof eventId === 'string' && eventId.startsWith('~');

export type CachedRoomEventPage = {
  events: CachedRoomEvent[];
  hasMoreBefore: boolean;
  beforeToken?: string | null;
};

export type CachedThreadEventPage = {
  /** Durable targets checked for this overview tail and the held root revision. */
  removed?: ReadonlySet<string>;
  rootEvent?: Partial<IEvent>;
  events: CachedThreadEvent[];
  hasMoreBefore: boolean;
  beforeToken?: string | null;
  expectedReplyCount?: number;
  snapshotComplete?: boolean;
  relationSnapshotComplete?: boolean;
  tailLoaded?: boolean;
};

const toRawEventInternal = (
  raw: Partial<IEvent> | undefined
): (Partial<IEvent> & { event_id: string; origin_server_ts: number }) | undefined => {
  if (!raw || typeof raw.event_id !== 'string' || raw.event_id.length === 0) return undefined;
  return {
    ...raw,
    event_id: raw.event_id,
    origin_server_ts:
      typeof raw.origin_server_ts === 'number' && Number.isFinite(raw.origin_server_ts)
        ? raw.origin_server_ts
        : 0,
  };
};

type ScopedCursorOptions = {
  sessionId: string;
  roomId: string;
  scope: string;
  limit: number;
  upperBound?: CursorAnchor;
  /** Also the events of the bound's millisecond that sort after it (the room and thread pagers). */
  withBeforeMillisecond?: boolean;
  shouldSkip: (record: CachedEventRecord, rawEvent: Partial<IEvent>) => boolean;
};

type ScopedCursorResult = {
  events: (Partial<IEvent> & { event_id: string; origin_server_ts: number })[];
  hasMoreBefore: boolean;
  meta: CachedMetaRecord | undefined;
};

// Read a tail in three requests instead of keeping the transaction open for a turn per row.
const readNewestPage = (
  index: IDBIndex,
  range: IDBKeyRange,
  limit: number,
  take: (record: CachedEventRecord) => CachedThreadEvent | undefined,
  done: (events: CachedThreadEvent[], hasMoreBefore: boolean) => void
): void => {
  const events: CachedThreadEvent[] = [];
  const read = (page: IDBKeyRange) => {
    // Allow for a stored root and one more valid row to tell whether there is older history.
    const count = limit - events.length + 2;
    const oldest = index.openKeyCursor(page, 'prev');
    let advance = count - 1;
    oldest.onsuccess = () => {
      const cursor = oldest.result;
      if (advance > 0) {
        if (!cursor) return done(events, false);
        cursor.advance(advance);
        advance = 0;
        return;
      }
      const key = cursor?.key;
      const rows = index.getAll(
        key === undefined ? page : IDBKeyRange.bound(key, page.upper, false, page.upperOpen)
      );
      rows.onsuccess = () => {
        for (const record of (rows.result as CachedEventRecord[]).reverse()) {
          const event = take(record);
          if (!event) continue;
          if (events.length >= limit) return done(events, true);
          events.push(event);
        }
        // Skips can leave a full raw batch without enough usable rows. Continue below it.
        if (key !== undefined && indexedDB.cmp(key, page.lower) > 0)
          read(IDBKeyRange.bound(page.lower, key, page.lowerOpen, true));
        else done(events, false);
      };
    };
  };
  read(range);
};

export const runScopedCursor = async (
  options: ScopedCursorOptions
): Promise<ScopedCursorResult> => {
  const db = await openCacheStore(options.sessionId);
  if (!db || options.limit <= 0) {
    return { events: [], hasMoreBefore: false, meta: undefined };
  }

  return new Promise<ScopedCursorResult>((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const metaStore = transaction.objectStore(META_STORE);
    const index = eventStore.index(EVENTS_BY_SCOPE_TS_INDEX);

    const lower = [options.roomId, options.scope, 0, ''];
    const upper = options.upperBound
      ? [options.roomId, options.scope, options.upperBound.ts, options.upperBound.eventId]
      : [options.roomId, options.scope, MAX_EVENT_TS, MAX_EVENT_ID];
    const range = IDBKeyRange.bound(lower, upper, false, !!options.upperBound);

    const metaRequest = metaStore.get(buildMetaKey(options.roomId, options.scope));

    let events: CachedThreadEvent[] = [];
    const beforeMillisecond: typeof events = [];
    let hasMoreBefore = false;
    const take = (record: CachedEventRecord) => {
      const normalized = toRawEventInternal(record.rawEvent);
      return normalized &&
        !isOtherRoomEvent(normalized, options.roomId) &&
        !options.shouldSkip(record, normalized)
        ? normalized
        : undefined;
    };

    // The bound's millisecond above the bound, newest first as the cursor reads, outside the limit.
    if (options.upperBound && options.withBeforeMillisecond) {
      const sameMillisecond = index.getAll(
        IDBKeyRange.bound(
          upper,
          [options.roomId, options.scope, options.upperBound.ts, MAX_EVENT_ID],
          true
        )
      );
      sameMillisecond.onsuccess = () => {
        (sameMillisecond.result as CachedEventRecord[]).reverse().forEach((record) => {
          const normalized = take(record);
          if (normalized) beforeMillisecond.push(normalized);
        });
      };
    }

    readNewestPage(index, range, options.limit, take, (page, hasMore) => {
      events = page;
      hasMoreBefore = hasMore;
    });

    transaction.oncomplete = () =>
      resolve({
        events: [...beforeMillisecond, ...events],
        hasMoreBefore,
        meta: metaRequest.result as CachedMetaRecord | undefined,
      });
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
};

// --- Room API ---

export const loadLatestCachedRoomEvents = async (
  sessionId: string,
  roomId: string,
  limit: number
): Promise<CachedRoomEventPage> => {
  const { events, hasMoreBefore, meta } = await runScopedCursor({
    sessionId,
    roomId,
    scope: ROOM_SCOPE,
    limit,
    shouldSkip: (_record, rawEvent) => isRawLocalEchoEventId(rawEvent.event_id),
  });
  const orderedEvents = events.reverse() as CachedRoomEvent[];
  return {
    events: orderedEvents,
    hasMoreBefore,
    beforeToken: getCachedPaginationToken(meta?.beforeTokens, orderedEvents[0]?.event_id),
  };
};

/**
 * The room's cached events before `before`, oldest first. With `withBeforeMillisecond`, the page
 * also holds the events of `before`'s millisecond that sort after it, some of which are older on
 * the server and on no other page; the caller must drop those it holds.
 */
export const loadCachedRoomEventsBefore = async (
  sessionId: string,
  roomId: string,
  before: CursorAnchor | undefined,
  limit: number,
  { withBeforeMillisecond }: { withBeforeMillisecond?: boolean } = {}
): Promise<CachedRoomEventPage> => {
  if (!before) return { events: [], hasMoreBefore: false };
  const { events, hasMoreBefore, meta } = await runScopedCursor({
    sessionId,
    roomId,
    scope: ROOM_SCOPE,
    limit,
    upperBound: before,
    withBeforeMillisecond,
    shouldSkip: (_record, rawEvent) => isRawLocalEchoEventId(rawEvent.event_id),
  });
  const orderedEvents = events.reverse() as CachedRoomEvent[];
  return {
    events: orderedEvents,
    hasMoreBefore,
    beforeToken: getCachedPaginationToken(meta?.beforeTokens, orderedEvents[0]?.event_id),
  };
};

export const loadCachedRoomPaginationToken = async (
  sessionId: string,
  roomId: string,
  eventId: string | undefined
): Promise<string | null | undefined> => {
  if (!eventId) return undefined;
  const db = await openCacheStore(sessionId);
  if (!db) return undefined;

  return new Promise<string | null | undefined>((resolve, reject) => {
    const transaction = db.transaction(META_STORE, 'readonly');
    const metaStore = transaction.objectStore(META_STORE);
    const metaRequest = metaStore.get(buildMetaKey(roomId, ROOM_SCOPE));

    transaction.oncomplete = () => {
      const meta = metaRequest.result as CachedMetaRecord | undefined;
      resolve(getCachedPaginationToken(meta?.beforeTokens, eventId));
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
    metaRequest.onerror = () => reject(metaRequest.error);
  });
};

export const loadCachedRoomEvent = async (
  sessionId: string,
  roomId: string,
  eventId: string
): Promise<CachedRoomEvent | undefined> => {
  if (isRawLocalEchoEventId(eventId)) return undefined;
  const db = await openCacheStore(sessionId);
  if (!db) return undefined;

  return new Promise<CachedRoomEvent | undefined>((resolve, reject) => {
    const transaction = db.transaction(EVENTS_STORE, 'readonly');
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const eventRequest = eventStore.get(buildEventCacheKey(roomId, ROOM_SCOPE, eventId));

    transaction.oncomplete = () => {
      const record = eventRequest.result as CachedEventRecord | undefined;
      const normalized = record ? toRawEventInternal(record.rawEvent) : undefined;
      if (!normalized) {
        resolve(undefined);
        return;
      }
      if (isRawLocalEchoEventId(normalized.event_id) || isOtherRoomEvent(normalized, roomId)) {
        resolve(undefined);
        return;
      }
      resolve(normalized);
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
    eventRequest.onerror = () => reject(eventRequest.error);
  });
};

export const PAGE_SIZE = 32;
const THREAD_ROOT_CURSOR_PAGE_SIZE = 8;

/** Resolve events without knowing their thread. Duplicate scope copies use the
 * same revision/tombstone merge as normal persistence, never scope precedence. */
export const loadCachedEventsAcrossRoomScopes = async (
  sessionId: string,
  roomId: string,
  eventIds: readonly string[],
  roomScopeIds?: Set<string>,
  mode: 'background' | 'interactive' = 'background'
): Promise<Map<string, Partial<IEvent>>> => {
  const uniqueIds = [...new Set(eventIds)];
  const loaded = new Map<string, Partial<IEvent>>();
  if (!uniqueIds.length) return loaded;
  const db = await openCacheStore(sessionId);
  if (!db) return loaded;
  const reads: Promise<void>[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += PAGE_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + PAGE_SIZE);
    const read = () => readEventsAcrossRoomScopesChunk(db, roomId, chunk, loaded, roomScopeIds);
    if (mode === 'interactive') {
      // Open every bounded read up front so later chunks do not queue behind later writers.
      reads.push(read());
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await enqueueCacheBackgroundWork(sessionId, read);
    if (offset + PAGE_SIZE < uniqueIds.length) {
      // eslint-disable-next-line no-await-in-loop
      await yieldMacrotask();
    }
  }
  if (reads.length) await Promise.all(reads);
  return loaded;
};

const readEventsAcrossRoomScopesChunk = (
  db: IDBDatabase,
  roomId: string,
  ids: readonly string[],
  loaded: Map<string, Partial<IEvent>>,
  roomScopeIds: Set<string> | undefined
): Promise<void> =>
  new Promise((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    const index = transaction.objectStore(EVENTS_STORE).index(EVENTS_BY_ROOM_EVENT_INDEX);
    const meta = transaction.objectStore(META_STORE);
    const requests = ids.map((id) => ({
      id,
      events: index.getAll([roomId, id]),
      root: meta.get(buildMetaKey(roomId, id)),
    }));
    transaction.oncomplete = () => {
      for (const { id, events, root } of requests) {
        let merged = (root.result as CachedMetaRecord | undefined)?.rootEvent;
        // A copy naming another room lends nothing. A root naming another room hides every copy.
        if (isOtherRoomEvent(merged, roomId)) continue;
        for (const row of events.result as CachedEventRecord[]) {
          if (isOtherRoomEvent(row.rawEvent, roomId)) continue;
          if (row.scope === ROOM_SCOPE) roomScopeIds?.add(id);
          merged = mergeRawEventRevisions(merged, row.rawEvent);
        }
        if (merged) loaded.set(id, merged);
      }
      resolve();
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });

export const loadCachedEventAcrossRoomScopes = (
  sessionId: string,
  roomId: string,
  eventId: string
): Promise<Partial<IEvent> | undefined> =>
  loadCachedEventsAcrossRoomScopes(sessionId, roomId, [eventId]).then((map) => map.get(eventId));

/** Bounded durable retry scan, independent of the server history cursor. */
export const loadRoomOfflineEventBatch = async (
  sessionId: string,
  roomId: string,
  afterEventId?: string,
  limit = 200
): Promise<{
  events: Partial<IEvent>[];
  roomScopeIds: ReadonlySet<string>;
  nextEventId?: string;
}> => {
  const roomScopeIds = new Set<string>();
  const db = await openCacheStore(sessionId);
  if (!db) return { events: [], roomScopeIds };
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(EVENTS_STORE, 'readonly');
    const events = new Map<string, Partial<IEvent>>();
    const request = transaction
      .objectStore(EVENTS_STORE)
      .index(EVENTS_BY_ROOM_EVENT_INDEX)
      .openCursor(
        IDBKeyRange.bound([roomId, afterEventId ?? ''], [roomId, MAX_EVENT_ID], !!afterEventId)
      );
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve({ events: [...events.values()], roomScopeIds });
        return;
      }
      const row = cursor.value as CachedEventRecord;
      if (isOtherRoomEvent(row.rawEvent, roomId)) {
        cursor.continue();
        return;
      }
      if (!events.has(row.eventId) && events.size >= limit) {
        resolve({
          events: [...events.values()],
          roomScopeIds,
          nextEventId: [...events.keys()].at(-1),
        });
        return;
      }
      if (row.scope === ROOM_SCOPE) roomScopeIds.add(row.eventId);
      events.set(row.eventId, mergeRawEventRevisions(events.get(row.eventId), row.rawEvent));
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
};

// --- Thread API ---

export type CachedThreadRoot = {
  rootEvent: Partial<IEvent>;
  latestReply?: Partial<IEvent>;
};

const inFlightThreadRootReads = new Map<string, Promise<CachedThreadRoot[]>>();

export const resetThreadRootReadsForTesting = (): void => inFlightThreadRootReads.clear();

const readThreadRootCopies = (
  events: IDBObjectStore,
  roomId: string,
  scope: string,
  meta: CachedMetaRecord | undefined,
  onRoot: (entry: CachedThreadRoot) => void
): void => {
  if (
    meta &&
    (meta.roomId !== roomId || meta.scope !== scope || isOtherRoomEvent(meta.rootEvent, roomId))
  )
    return;
  // A downloaded reply can precede its root, which may exist only in room scope.
  const copies = events.index(EVENTS_BY_ROOM_EVENT_INDEX).getAll([roomId, scope]);
  copies.onsuccess = () => {
    let root = meta?.rootEvent;
    (copies.result as CachedEventRecord[]).forEach((row) => {
      if (!isOtherRoomEvent(row.rawEvent, roomId))
        root = mergeRawEventRevisions(root, row.rawEvent);
    });
    if (root?.event_id === scope) onRoot({ rootEvent: root });
  };
};

const readNewestRootReplies = (
  events: IDBObjectStore,
  roomId: string,
  scope: string,
  entry: CachedThreadRoot,
  summarizedOnly = false
): void => {
  const { rootEvent } = entry;
  const summaryLatest = getSummaryLatestEvent(rootEvent);
  if (summarizedOnly && !summaryLatest) return;
  const newerReplies: Partial<IEvent>[] = [];
  const latest = events
    .index(EVENTS_BY_SCOPE_TS_INDEX)
    .openCursor(
      IDBKeyRange.bound([roomId, scope, 0, ''], [roomId, scope, MAX_EVENT_TS, MAX_EVENT_ID]),
      'prev'
    );
  latest.onsuccess = () => {
    const cursor = latest.result;
    const event = (cursor?.value as CachedEventRecord | undefined)?.rawEvent;
    if (cursor && isOtherRoomEvent(event, roomId)) {
      cursor.continue();
      return;
    }
    if (!cursor || !event || (summaryLatest && isOlderThanSummary(event, summaryLatest))) {
      if (summaryLatest) entry.rootEvent = withNewestCachedReplies(rootEvent, newerReplies);
      return;
    }
    // A plain root needs actual thread reply evidence, not standalone edits or reactions.
    const relation = event.content?.['m.relates_to'];
    if (relation?.rel_type === 'm.thread' && relation.event_id === scope) {
      if (!summaryLatest) {
        entry.latestReply = event;
        return;
      }
      newerReplies.push(event);
      if (event.event_id === summaryLatest.event_id) {
        entry.rootEvent = withNewestCachedReplies(rootEvent, newerReplies);
        return;
      }
    }
    cursor.continue();
  };
};

const readThreadRootPage = (
  db: IDBDatabase,
  read: (metas: IDBObjectStore, events: IDBObjectStore) => void
): Promise<void> =>
  new Promise((resolve, reject) => {
    const tx = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    read(tx.objectStore(META_STORE), tx.objectStore(EVENTS_STORE));
  });

const readRoomThreadRoots = async (
  sessionId: string,
  roomId: string
): Promise<CachedThreadRoot[]> => {
  const db = await openCacheStore(sessionId);
  if (!db) return [];
  const roots: CachedThreadRoot[] = [];
  const upper = buildMetaKey(roomId, '%');
  let range = IDBKeyRange.bound(buildMetaKey(roomId, '$'), upper, false, true);
  for (;;) {
    let lastKey: string | undefined;
    // eslint-disable-next-line no-await-in-loop
    await enqueueCacheBackgroundWork(sessionId, () =>
      readThreadRootPage(db, (metas, events) => {
        const page = metas.getAll(range, THREAD_ROOT_CURSOR_PAGE_SIZE);
        page.onsuccess = () => {
          const rows = page.result as CachedMetaRecord[];
          rows.forEach((meta) => {
            // Older rows may carry scopes of any type.
            if (typeof meta.scope !== 'string' || !meta.scope.startsWith('$')) return;
            readThreadRootCopies(events, roomId, meta.scope, meta, (entry) => {
              roots.push(entry);
              readNewestRootReplies(events, roomId, meta.scope, entry);
            });
          });
          if (rows.length === THREAD_ROOT_CURSOR_PAGE_SIZE) lastKey = rows.at(-1)?.metaKey;
        };
      })
    );
    if (!lastKey) return roots;
    range = IDBKeyRange.bound(lastKey, upper, true, true);
    // eslint-disable-next-line no-await-in-loop
    await yieldMacrotask();
  }
};

/** Enumerate known threads without walking the room's message history. */
export const loadCachedThreadRootsForRoom = (
  sessionId: string,
  roomId: string
): Promise<CachedThreadRoot[]> => {
  const key = JSON.stringify([sessionId, roomId]);
  const running = inFlightThreadRootReads.get(key);
  if (running) return running;
  const read = readRoomThreadRoots(sessionId, roomId).finally(() => {
    if (inFlightThreadRootReads.get(key) === read) inFlightThreadRootReads.delete(key);
  });
  inFlightThreadRootReads.set(key, read);
  return read;
};

/** Read just the requested roots, reconciling bundled summaries with newer cached replies. */
export const loadCachedThreadRootsByIds = async (
  sessionId: string,
  roomId: string,
  threadIds: readonly string[]
): Promise<CachedThreadRoot[]> => {
  const ids = [...new Set(threadIds.filter((id) => id.startsWith('$')))];
  if (ids.length === 0) return [];
  const db = await openCacheStore(sessionId);
  if (!db) return [];
  const roots: CachedThreadRoot[] = [];
  for (let offset = 0; offset < ids.length; offset += THREAD_ROOT_CURSOR_PAGE_SIZE) {
    const chunk = ids.slice(offset, offset + THREAD_ROOT_CURSOR_PAGE_SIZE);
    // eslint-disable-next-line no-await-in-loop
    await enqueueCacheBackgroundWork(sessionId, () =>
      readThreadRootPage(db, (metas, events) => {
        chunk.forEach((id) => {
          const meta = metas.get(buildMetaKey(roomId, id));
          meta.onsuccess = () => {
            readThreadRootCopies(
              events,
              roomId,
              id,
              meta.result as CachedMetaRecord | undefined,
              (entry) => {
                roots.push(entry);
                readNewestRootReplies(events, roomId, id, entry, true);
              }
            );
          };
        });
      })
    );
    if (offset + THREAD_ROOT_CURSOR_PAGE_SIZE < ids.length) {
      // eslint-disable-next-line no-await-in-loop
      await yieldMacrotask();
    }
  }
  return roots;
};

/**
 * Assemble a CachedThreadEventPage from a meta row + ordered replies.
 * Passing `undefined` for `meta` produces a "no cached state" page
 * (snapshot flags false, no beforeToken) — used both when the cache is
 * empty AND for the batch loader's early-return shape so every returned
 * page carries the same field set.
 */
const buildThreadEventPage = (
  meta: CachedMetaRecord | undefined,
  orderedEvents: CachedThreadEvent[],
  hasMoreBefore: boolean,
  roomId: string
): CachedThreadEventPage =>
  isOtherRoomEvent(meta?.rootEvent, roomId)
    ? buildThreadEventPage(undefined, [], false, roomId)
    : {
        rootEvent: meta?.rootEvent,
        events: orderedEvents,
        hasMoreBefore,
        beforeToken: getCachedPaginationToken(meta?.beforeTokens, orderedEvents[0]?.event_id),
        expectedReplyCount: normalizeExpectedReplyCount(meta?.expectedReplyCount),
        snapshotComplete: meta?.snapshotComplete === true,
        relationSnapshotComplete: meta?.relationSnapshotComplete === true,
        tailLoaded: meta?.tailLoaded === true,
      };

const readThreadReply = (record: CachedEventRecord, roomId: string, threadId: string) =>
  record.eventId === threadId || isOtherRoomEvent(record.rawEvent, roomId)
    ? undefined
    : toRawEventInternal(record.rawEvent);

export const readCachedThreadSnapshot = async (
  sessionId: string,
  roomId: string,
  threadId: string
): Promise<CachedThreadEventPage> => {
  const db = await openCacheStore(sessionId);
  if (!db) return buildThreadEventPage(undefined, [], false, roomId);

  const transaction = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
  const meta = transaction.objectStore(META_STORE).get(buildMetaKey(roomId, threadId));
  const rows = transaction
    .objectStore(EVENTS_STORE)
    .index(EVENTS_BY_SCOPE_TS_INDEX)
    .getAll(
      IDBKeyRange.bound([roomId, threadId, 0, ''], [roomId, threadId, MAX_EVENT_TS, MAX_EVENT_ID])
    );
  const done = transactionComplete(transaction);
  transaction.commit();
  await done;
  const events = (rows.result as CachedEventRecord[]).flatMap(
    (record) => readThreadReply(record, roomId, threadId) ?? []
  );
  return buildThreadEventPage(meta.result as CachedMetaRecord | undefined, events, false, roomId);
};

export const loadLatestCachedThreadEvents = async (
  sessionId: string,
  roomId: string,
  threadId: string,
  limit: number
): Promise<CachedThreadEventPage> => {
  const { events, hasMoreBefore, meta } = await runScopedCursor({
    sessionId,
    roomId,
    scope: threadId,
    limit,
    shouldSkip: (record) => record.eventId === threadId,
  });
  return buildThreadEventPage(meta, events.reverse(), hasMoreBefore, roomId);
};

/** Read bounded chunks of thread tails, releasing IndexedDB between transactions. */
export const loadLatestCachedThreadEventsBatch = async (
  sessionId: string,
  roomId: string,
  threadIds: readonly string[],
  limit: number,
  heldRootEdits?: ReadonlyMap<string, string | null> // null: held root without an edit
): Promise<Map<string, CachedThreadEventPage>> => {
  const uniqueThreadIds = Array.from(new Set(threadIds));
  const pages = new Map<string, CachedThreadEventPage>();
  if (uniqueThreadIds.length === 0) return pages;
  const db = await openCacheStore(sessionId);
  if (!db || limit <= 0) {
    uniqueThreadIds.forEach((threadId) => {
      pages.set(threadId, buildThreadEventPage(undefined, [], false, roomId));
    });
    return pages;
  }

  const chunkSize = Math.max(1, Math.min(4, Math.floor(128 / Math.max(1, limit))));
  for (let offset = 0; offset < uniqueThreadIds.length; offset += chunkSize) {
    const chunk = uniqueThreadIds.slice(offset, offset + chunkSize);
    // eslint-disable-next-line no-await-in-loop
    await enqueueCacheBackgroundWork(sessionId, () =>
      runLatestCachedThreadEventsChunk(db, roomId, chunk, limit, pages, heldRootEdits)
    );
    if (offset + chunkSize < uniqueThreadIds.length) {
      // eslint-disable-next-line no-await-in-loop
      await yieldMacrotask();
    }
  }
  return pages;
};

const runLatestCachedThreadEventsChunk = async (
  db: IDBDatabase,
  roomId: string,
  threadIds: readonly string[],
  limit: number,
  pages: Map<string, CachedThreadEventPage>,
  heldRootEdits?: ReadonlyMap<string, string | null>
): Promise<void> => {
  const collect: (() => void)[] = [];
  await readThreadRootPage(db, (metaStore, eventsStore) => {
    const eventIndex = eventsStore.index(EVENTS_BY_SCOPE_TS_INDEX);
    threadIds.forEach((threadId) => {
      let events: CachedThreadEvent[] = [];
      let hasMoreBefore = false;
      const range = IDBKeyRange.bound(
        [roomId, threadId, 0, ''],
        [roomId, threadId, MAX_EVENT_TS, MAX_EVENT_ID]
      );
      let removed: ReadonlySet<string> | undefined;
      const metaRequest = metaStore.get(buildMetaKey(roomId, threadId));
      readNewestPage(
        eventIndex,
        range,
        limit,
        (record) => readThreadReply(record, roomId, threadId),
        (page, hasMore) => {
          events = page;
          hasMoreBefore = hasMore;
          const candidates = collectRawRedactionTargets(events);
          const heldEdit = heldRootEdits?.get(threadId);
          if (heldEdit) candidates.add(heldEdit).add(threadId);
          // A held unedited root only needs a marker if it disappeared from metadata.
          const meta = metaRequest.result as CachedMetaRecord | undefined;
          if (heldEdit === null && !meta?.rootEvent) candidates.add(threadId);
          if (candidates.size)
            loadBatchRedactions(metaStore, roomId, candidates, NO_EVENT_IDS, (ids) => {
              removed = ids;
            });
        }
      );
      collect.push(() => {
        const meta = metaRequest.result as CachedMetaRecord | undefined;
        const page = buildThreadEventPage(meta, events.reverse(), hasMoreBefore, roomId);
        if (removed?.size) page.removed = removed;
        pages.set(threadId, page);
      });
    });
  });
  collect.forEach((finish) => finish());
};

/**
 * The thread's cached replies before `before`, oldest first. With `withBeforeMillisecond`, the page
 * also holds the replies of `before`'s millisecond that sort after it, as
 * `loadCachedRoomEventsBefore` does; the caller must drop those it holds.
 */
export const loadCachedThreadEventsBefore = async (
  sessionId: string,
  roomId: string,
  threadId: string,
  before: CursorAnchor | undefined,
  limit: number,
  { withBeforeMillisecond }: { withBeforeMillisecond?: boolean } = {}
): Promise<CachedThreadEventPage> => {
  if (!before) return buildThreadEventPage(undefined, [], false, roomId);
  const { events, hasMoreBefore, meta } = await runScopedCursor({
    sessionId,
    roomId,
    scope: threadId,
    limit,
    upperBound: before,
    withBeforeMillisecond,
    shouldSkip: (record) => record.eventId === threadId,
  });
  return buildThreadEventPage(meta, events.reverse(), hasMoreBefore, roomId);
};

export const loadCachedThreadEvent = async (
  sessionId: string,
  roomId: string,
  threadId: string,
  eventId: string
): Promise<CachedThreadEvent | undefined> => {
  const db = await openCacheStore(sessionId);
  if (!db) return undefined;

  return new Promise<CachedThreadEvent | undefined>((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const metaStore = transaction.objectStore(META_STORE);
    const eventRequest = eventStore.get(buildEventCacheKey(roomId, threadId, eventId));
    // The thread's meta row: its root, and the room the thread is.
    const metaRequest = metaStore.get(buildMetaKey(roomId, threadId));

    transaction.oncomplete = () => {
      const record = eventRequest.result as CachedEventRecord | undefined;
      const meta = metaRequest.result as CachedMetaRecord | undefined;
      // A copy that names another room is skipped; the root then comes from the meta row.
      const own =
        record && !isOtherRoomEvent(record.rawEvent, roomId) ? record.rawEvent : undefined;
      const raw = own ?? (eventId === threadId ? meta?.rootEvent : undefined);
      resolve(isOtherRoomEvent(meta?.rootEvent, roomId) ? undefined : toRawEventInternal(raw));
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
    eventRequest.onerror = () => reject(eventRequest.error);
    metaRequest.onerror = () => reject(metaRequest.error);
  });
};
