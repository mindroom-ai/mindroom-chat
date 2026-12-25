import type { IEvent } from 'matrix-js-sdk';
import { mergeRawEventRevisions } from '../../../matrix/eventRevision';
import { getCachedPaginationToken } from '../eventCacheTokenUtils';
import { yieldMacrotask } from './cacheStorePages';
import { enqueueCacheWork, type CachePriority } from './cacheScheduler';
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
  type CachedRoomEvent,
  type CachedThreadEvent,
  type CursorAnchor,
} from './cacheStoreNormalize';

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

export const toRawEventInternal = (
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
export const readNewestPage = (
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

/** Resolve events without knowing their thread. Duplicate scope copies use the
 * same revision/tombstone merge as normal persistence, never scope precedence.
 * A save can commit between two chunks, so the result is not one database snapshot. */
export const loadCachedEventsAcrossRoomScopes = async (
  sessionId: string,
  roomId: string,
  eventIds: readonly string[],
  priority: CachePriority,
  roomScopeIds?: Set<string>
): Promise<Map<string, Partial<IEvent>>> => {
  const uniqueIds = [...new Set(eventIds)];
  const loaded = new Map<string, Partial<IEvent>>();
  if (!uniqueIds.length) return loaded;
  const db = await openCacheStore(sessionId);
  if (!db) return loaded;
  const reads: Promise<void>[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += PAGE_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + PAGE_SIZE);
    const read = enqueueCacheWork(sessionId, priority, () =>
      readEventsAcrossRoomScopesChunk(db, roomId, chunk, loaded, roomScopeIds)
    );
    if (priority === 'interactive') {
      // Take every turn up front, so chunks run together as far as the lane allows.
      reads.push(read);
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await read;
    if (offset + PAGE_SIZE < uniqueIds.length) {
      // eslint-disable-next-line no-await-in-loop
      await yieldMacrotask();
    }
  }
  await Promise.all(reads);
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
  loadCachedEventsAcrossRoomScopes(sessionId, roomId, [eventId], 'background').then((map) =>
    map.get(eventId)
  );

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
