import { KnownMembership, type IEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { getSameSenderBundledEdit } from '../../../matrix/editEvent';
import { matchesEnum } from '../../../lib/matchesEnum';
import { isClientDeactivated } from '../../../matrix/client/closeClient';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  openCacheStore,
} from './cacheStoreDb';
import { notifyHistoryCacheChange } from '../historyCacheChanges';
import { OFFLINE_SCOPE } from './cacheStoreMeta';
import { requestResult, transactionComplete } from './cacheStorePages';
import { purgeRecallVectors } from './cacheStoreRecall';
import { buildMetaKey, META_STORE, type CachedMetaRecord } from './cacheStoreSchema';

const ACCESS = '__recall_access';
const receiptScope = (id: string) => `${ACCESS}|${id}`;
export type RecallAccessRecord = {
  memberId: string | null;
  memberTs: number;
  /** No generation is needed until the original access is lost. */
  generation?: string;
};

const open = async (sessionId: string) => {
  const db = await openCacheStore(sessionId, false);
  if (!db) throw new Error('History cache unavailable');
  return db;
};

/** The authenticated own membership state, not the presence of a room cache or timeline. */
export const recallMembership = (mx: MatrixClient, room: Room) =>
  matchesEnum(room.getMyMembership?.(), KnownMembership.Join)
    ? room.getMember?.(mx.getUserId?.() ?? '')?.events.member
    : undefined;

export async function bindRecallAccess(sessionId: string, mx: MatrixClient, room: Room) {
  const member = recallMembership(mx, room);
  const memberId = member?.getId();
  const generation = await updateAccess(sessionId, room.roomId, (previous) => {
    if (
      isClientDeactivated(mx) ||
      mx.getRoom(room.roomId) !== room ||
      recallMembership(mx, room) !== member
    )
      return previous;
    if (!member || !memberId || previous?.memberId === memberId) return previous;
    // A stale sync snapshot in another tab must not replace a newer authenticated membership.
    if (previous && member.getTs() < previous.memberTs) return previous;
    const profileUpdate =
      member.getPrevContent().membership === 'join' &&
      member.getUnsigned().replaces_state === previous?.memberId;
    return {
      memberId,
      memberTs: member.getTs(),
      generation: previous && !profileUpdate ? crypto.randomUUID() : previous?.generation,
    };
  });
  // An unknown/stale membership may only read a cache whose access has never changed.
  return generation?.memberId === memberId ? generation?.generation : generation ? null : undefined;
}

/** Called by the sync owner even if recall is disabled. Keep the old rows, but not their grant. */
export const revokeRecallAccess = (sessionId: string, roomId: string) =>
  updateAccess(sessionId, roomId, (previous) =>
    previous?.memberId === null
      ? previous
      : {
          memberId: null,
          memberTs: previous?.memberTs ?? 0,
          generation: crypto.randomUUID(),
        }
  );

async function updateAccess(
  sessionId: string,
  roomId: string,
  update: (previous?: RecallAccessRecord) => RecallAccessRecord | undefined
) {
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  const db = await open(sessionId);
  const txn = db.transaction(META_STORE, 'readwrite');
  const done = transactionComplete(txn);
  const meta = txn.objectStore(META_STORE);
  const metaKey = buildMetaKey(roomId, ACCESS);
  let next: RecallAccessRecord | undefined;
  let changed = false;
  const request = meta.get(metaKey);
  request.onsuccess = () => {
    const previous = (request.result as CachedMetaRecord | undefined)?.recallAccess;
    next = isCacheStoreWriteLeaseCurrent(lease) ? update(previous) : previous;
    changed = next?.generation !== previous?.generation;
    if (next && next !== previous) {
      meta.put({
        metaKey,
        roomId,
        scope: ACCESS,
        recallAccess: next,
        updatedAt: Date.now(),
      } satisfies CachedMetaRecord);
      if (changed) {
        // A cursor or exhausted marker from the old membership cannot prove new coverage.
        const cursor = meta.get(buildMetaKey(roomId, OFFLINE_SCOPE));
        cursor.onsuccess = () => {
          const row = cursor.result as CachedMetaRecord | undefined;
          if (row?.offline)
            meta.put({
              ...row,
              offline: {
                ...row.offline,
                nextToken: null,
                exhausted: false,
                savedEvents: 0,
                recentTokens: [],
              },
            });
        };
      }
    }
  };
  await done;
  if (changed && isCacheStoreWriteLeaseCurrent(lease)) {
    notifyHistoryCacheChange(sessionId, { roomId, ids: [], accessChanged: true });
    void purgeRecallVectors(sessionId, roomId).catch(() => undefined);
  }
  return next;
}

/** Receipt writing is separate from local cache saves: only transport owners call it. */
async function recordRecallObservations(
  sessionId: string,
  roomId: string,
  generation: string | null | undefined,
  ids: readonly string[],
  current: () => boolean
) {
  if (!generation || !ids.length || !current()) return;
  const db = await open(sessionId);
  const txn = db.transaction(META_STORE, 'readwrite');
  const done = transactionComplete(txn);
  const meta = txn.objectStore(META_STORE);
  let admitted = false;
  const request = meta.get(buildMetaKey(roomId, ACCESS));
  request.onsuccess = () => {
    const access = request.result as CachedMetaRecord | undefined;
    admitted = current() && generation === access?.recallAccess?.generation;
    if (admitted)
      for (const id of ids) {
        const scope = receiptScope(id);
        meta.put({
          metaKey: buildMetaKey(roomId, scope),
          roomId,
          scope,
          recallGeneration: generation,
          updatedAt: Date.now(),
        } satisfies CachedMetaRecord);
      }
  };
  await done;
  if (admitted) notifyHistoryCacheChange(sessionId, { roomId, ids: [...ids] });
}

/** For rejoined rooms, admit only IDs observed under this generation. */
export async function filterRecallObservations(
  sessionId: string,
  roomId: string,
  generation: string | null | undefined,
  ids: readonly string[]
): Promise<ReadonlySet<string>> {
  if (generation === undefined) return new Set(ids);
  if (generation === null || !ids.length) return new Set();
  const db = await open(sessionId);
  const meta = db.transaction(META_STORE).objectStore(META_STORE);
  const observed = await Promise.all(
    ids.map(async (id) => {
      const row = (await requestResult(meta.get(buildMetaKey(roomId, receiptScope(id))))) as
        CachedMetaRecord | undefined;
      return row?.recallGeneration === generation ? id : undefined;
    })
  );
  return new Set(observed.filter((id): id is string => id !== undefined));
}

/** Pin the membership before starting an authenticated history request, not after it returns. */
export async function captureRecallObservation(sessionId: string, mx: MatrixClient, room: Room) {
  const member = recallMembership(mx, room);

  const lease = captureCacheStoreWriteLease(sessionId, room.roomId);
  const current = () =>
    !isClientDeactivated(mx) &&
    isCacheStoreWriteLeaseCurrent(lease) &&
    (!member || (mx.getRoom(room.roomId) === room && recallMembership(mx, room) === member));
  const generation = member ? await bindRecallAccess(sessionId, mx, room).catch(() => null) : null;
  const confirm = (events: readonly Partial<IEvent>[]) =>
    recordRecallObservations(
      sessionId,
      room.roomId,
      generation,
      events.flatMap((event) =>
        [event.event_id, getSameSenderBundledEdit(event)?.event_id].filter(
          (id): id is string => !!id && !id.startsWith('~')
        )
      ),
      current
    ).catch(() => undefined);
  return { current, confirm };
}
