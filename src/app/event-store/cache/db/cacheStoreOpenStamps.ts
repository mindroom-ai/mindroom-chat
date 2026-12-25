import { holdEvictionOpenStamp } from './cacheEvictionProof';
import { enqueueCacheBackgroundWork, enqueueCacheWrite } from './cacheScheduler';
import {
  openCacheStore,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import { META_STORE, ROOM_SCOPE, buildMetaKey, type CachedMetaRecord } from './cacheStoreSchema';
import { openCacheWriteTransaction } from './cacheStoreTrace';

type OpenStamp = { roomId: string; scope: string; openedTs: number; lease: CacheStoreWriteLease };

const pendingOpenStamps = new Map<
  string,
  { entries: Map<string, OpenStamp>; holds: Map<string, () => void>; committed: Promise<void> }
>();

const drainOpenStamps = async (sessionId: string, entries: Map<string, OpenStamp>) => {
  const isCurrent = ([, { lease }]: [string, OpenStamp]) => isCacheStoreWriteLeaseCurrent(lease);
  const queued = [...entries].filter(isCurrent);
  if (!queued.length) return; // A queued stamp must not reopen a deleted account's cache.
  const db = await openCacheStore(sessionId);
  const live = queued.filter(isCurrent);
  if (!db || !live.length) return;

  await new Promise<void>((resolve, reject) => {
    const transaction = openCacheWriteTransaction(db, META_STORE, 'note_scopes_opened');
    const metaStore = transaction.objectStore(META_STORE);
    const now = Date.now();
    for (const [metaKey, { roomId, scope, openedTs, lease }] of live) {
      const getRequest = metaStore.get(metaKey);
      getRequest.onsuccess = () => {
        if (!isCacheStoreWriteLeaseCurrent(lease)) return;
        const currentMeta = getRequest.result as CachedMetaRecord | undefined;
        metaStore.put({
          ...(currentMeta ?? { metaKey, roomId, scope }),
          lastOpenedTs: Math.max(currentMeta?.lastOpenedTs ?? 0, openedTs),
          updatedAt: now,
        } satisfies CachedMetaRecord);
      };
    }
    transaction.oncomplete = () => resolve();
    // Request errors abort the transaction. Keep the write slot until that abort ends.
    transaction.onabort = () => reject(transaction.error);
  });
};

/** Coalesce queued stamps, then seal the batch before opening its transaction. */
const noteScopesOpened = (sessionId: string, roomId: string, scopes: readonly string[]) => {
  let pending = pendingOpenStamps.get(sessionId);
  if (!pending) {
    const entries = new Map<string, OpenStamp>();
    const holds = new Map<string, () => void>();
    const committed = enqueueCacheWrite(sessionId, async () => {
      pendingOpenStamps.delete(sessionId);
      try {
        await enqueueCacheBackgroundWork(sessionId, () => drainOpenStamps(sessionId, entries));
      } finally {
        holds.forEach((release) => release());
      }
    });
    pending = { entries, holds, committed };
    pendingOpenStamps.set(sessionId, pending);
  }
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  if (!pending.holds.has(roomId))
    pending.holds.set(roomId, holdEvictionOpenStamp(sessionId, roomId));
  const openedTs = Date.now();
  for (const scope of scopes) {
    const key = buildMetaKey(roomId, scope);
    const previous = pending.entries.get(key);
    if (
      !previous ||
      previous.openedTs <= openedTs ||
      !isCacheStoreWriteLeaseCurrent(previous.lease)
    ) {
      pending.entries.set(key, { roomId, scope, openedTs, lease });
    }
  }
  return pending.committed;
};

export const noteRoomOpened = (
  sessionId: string,
  roomId: string,
  threadId?: string
): Promise<void> =>
  noteScopesOpened(sessionId, roomId, threadId ? [ROOM_SCOPE, threadId] : [ROOM_SCOPE]);

export const noteThreadOpened = (
  sessionId: string,
  roomId: string,
  threadId: string
): Promise<void> => noteScopesOpened(sessionId, roomId, [threadId]);
