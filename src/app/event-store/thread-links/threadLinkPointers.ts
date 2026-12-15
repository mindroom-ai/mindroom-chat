import { isEventId } from '../../lib/matrixIds';
import { isCacheWritable } from '../cache/cacheHealth';
import { captureCacheStoreWriteLease } from '../cache/db/cacheStoreDb';
import { readMetaRecord, updateMetaRecord } from '../cache/db/cacheStoreMeta';
import { buildMetaKey, type CachedMetaRecord } from '../cache/db/cacheStoreSchema';

const SCOPE = '__thread_link_pointers';
// Four anchors cover two simple manual pairs; sixteen IDs allow several additional exact
// citation/origin spots while bounding point + edit checks. No cross-room links are remembered.
const MAX_EVENTS = 16;
const MAX_MANUAL_ROOTS = 4;
export type ThreadLinkPointers = NonNullable<CachedMetaRecord['threadLinkPointers']>;
const uniqueTail = (ids: readonly string[] | undefined, limit: number) =>
  Array.isArray(ids)
    ? [
        ...new Set(
          ids.filter((id: unknown): id is string => isEventId(id) && id.length <= 255).reverse()
        ),
      ]
        .slice(0, limit)
        .reverse()
    : [];

export const boundThreadLinkPointers = (pointers?: ThreadLinkPointers): ThreadLinkPointers => {
  const manualRoots = uniqueTail(pointers?.manualRoots, MAX_MANUAL_ROOTS);
  const events = uniqueTail(
    [...uniqueTail(pointers?.events, MAX_EVENTS), ...manualRoots],
    MAX_EVENTS
  );
  return { events, manualRoots };
};

export const loadThreadLinkPointers = async (sessionId: string, roomId: string) =>
  boundThreadLinkPointers((await readMetaRecord(sessionId, roomId, SCOPE))?.threadLinkPointers);

/** Keep local event IDs, never pair tokens, endpoint pairs, or decrypted contents. The pointers are
 * discovery hints, not proof: even an existing cache row may predate an edit or unlink. */
export function rememberThreadLinkPointers(
  sessionId: string,
  roomId: string,
  observed: ThreadLinkPointers,
  active: () => boolean
) {
  if (!isCacheWritable()) return Promise.resolve();
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  return updateMetaRecord(
    sessionId,
    roomId,
    SCOPE,
    (previous, store) => {
      if (!active()) return;
      const old = boundThreadLinkPointers(previous?.threadLinkPointers);
      const merge = (older: string[], newer: string[]) => [
        ...older.filter((id) => !newer.includes(id)),
        ...newer,
      ];
      const threadLinkPointers = boundThreadLinkPointers({
        events: merge(old.events, observed.events),
        manualRoots: merge(old.manualRoots, observed.manualRoots),
      });
      if (JSON.stringify(old) === JSON.stringify(threadLinkPointers)) return;
      store.put({
        metaKey: buildMetaKey(roomId, SCOPE),
        roomId,
        scope: SCOPE,
        updatedAt: Date.now(),
        threadLinkPointers,
      } satisfies CachedMetaRecord);
    },
    lease
  );
}

export const forgetThreadLinkPointers = (sessionId: string, roomId: string) =>
  updateMetaRecord(sessionId, roomId, SCOPE, (_previous, store) => {
    store.delete(buildMetaKey(roomId, SCOPE));
  });
