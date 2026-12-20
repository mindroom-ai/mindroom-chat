import {
  EventType,
  KnownMembership,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { getSameSenderBundledEdit } from '../../../matrix/editEvent';
import { randomUuid } from '../../../lib/randomUuid';
import { matchesEnum } from '../../../lib/matchesEnum';
import { isClientDeactivated } from '../../../matrix/client/closeClient';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  openCacheStore,
} from './cacheStoreDb';
import { notifyHistoryCacheChange } from '../historyCacheChanges';
import { isCacheWritable } from '../cacheHealth';
import { OFFLINE_SCOPE } from './cacheStoreMeta';
import { requestResult, transactionComplete } from './cacheStorePages';
import { purgeRecallVectors } from './cacheStoreRecall';
import { loadKnownRedactedRelationEventIds } from './cacheStoreRedactions';
import { maybeScheduleEvictionCheck } from './cacheEviction';
import { adjustRecallBytes } from './cacheStoreLedger';
import {
  buildMetaKey,
  EVENTS_STORE,
  META_STORE,
  ROOM_LEDGER_STORE,
  ROOM_SCOPE,
  type CachedMetaRecord,
} from './cacheStoreSchema';

const ACCESS = '__recall_access';
const receiptScope = (id: string) => `${ACCESS}|${id}`;
const receiptEncoder = new TextEncoder();
// Absent means the ordinary cursor already started under this access grant.
// An empty checkpoint means verification must start at the head.
type RecallVerification = { nextToken?: string; recentTokens?: string[]; exhausted?: true };

export type RecallAccessRecord = {
  memberId: string | null;
  memberTs: number;
  /** Absent only on legacy records, whose rows have no recall grant. */
  generation?: string;
  /** Subtotal of the current grant's receipts in the room's recall ledger charge. */
  receiptBytes?: number;
  /** Present only when an older download needs an explicit verification pass. */
  verification?: RecallVerification;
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

const isRecallProfileUpdate = (member: MatrixEvent, previous: RecallAccessRecord) =>
  !!previous.memberId &&
  member.getTs() >= previous.memberTs &&
  member.getPrevContent().membership === 'join' &&
  member.getUnsigned().replaces_state === previous.memberId;

export async function bindRecallAccess(sessionId: string, mx: MatrixClient, room: Room) {
  const member = recallMembership(mx, room);
  const memberId = member?.getId();
  if (!member || !memberId) return null;
  const current = () =>
    !isClientDeactivated(mx) &&
    mx.getRoom(room.roomId) === room &&
    recallMembership(mx, room) === member;
  const access = await updateAccess(
    sessionId,
    room.roomId,
    (previous) => {
      if (!current() || !isCacheWritable()) return previous;
      if (previous?.memberId === memberId && previous.generation) return previous;
      // A stale sync snapshot in another tab must not replace a newer authenticated membership.
      if (previous && member.getTs() < previous.memberTs) return previous;
      const profileUpdate = previous && isRecallProfileUpdate(member, previous);
      return {
        memberId,
        memberTs: member.getTs(),
        // Legacy caches have no proof linking their rows to this membership.
        generation: (profileUpdate && previous?.generation) || randomUuid(),
        verification: profileUpdate && previous?.generation ? previous.verification : undefined,
      };
    },
    isCacheWritable()
  );
  return current() &&
    access &&
    (access.memberId === memberId || isRecallProfileUpdate(member, access))
    ? (access.generation ?? null)
    : null;
}

/** Called by the sync owner even if recall is disabled. Keep downloaded rows, not old receipts. */
export const revokeRecallAccess = (sessionId: string, roomId: string) =>
  updateAccess(sessionId, roomId, (previous) =>
    previous?.memberId === null
      ? previous
      : {
          memberId: null,
          memberTs: previous?.memberTs ?? 0,
          generation: randomUuid(),
        }
  );

async function updateAccess(
  sessionId: string,
  roomId: string,
  update: (previous?: RecallAccessRecord) => RecallAccessRecord | undefined,
  write = true
) {
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  const db = await open(sessionId);
  const txn = write
    ? db.transaction([META_STORE, ROOM_LEDGER_STORE], 'readwrite')
    : db.transaction(META_STORE);
  const done = transactionComplete(txn);
  const meta = txn.objectStore(META_STORE);
  const metaKey = buildMetaKey(roomId, ACCESS);
  let next: RecallAccessRecord | undefined;
  let changed = false;
  const request = meta.get(metaKey);
  request.onsuccess = () => {
    const previous = (request.result as CachedMetaRecord | undefined)?.recallAccess;
    next = write && isCacheStoreWriteLeaseCurrent(lease) ? update(previous) : previous;
    changed = next?.generation !== previous?.generation;
    if (!next || next === previous) return;
    const record = { ...next, receiptBytes: changed ? undefined : previous?.receiptBytes };
    if (changed && previous?.generation) {
      // Delete the receipt prefix without touching the grant or ordinary offline metadata.
      const start = buildMetaKey(roomId, receiptScope(''));
      meta.delete(IDBKeyRange.bound(start, buildMetaKey(roomId, `${ACCESS}}`), false, true));
      adjustRecallBytes(txn, roomId, -(previous.receiptBytes ?? 0));
    }
    const save = () =>
      meta.put({
        metaKey,
        roomId,
        scope: ACCESS,
        recallAccess: record,
        updatedAt: Date.now(),
      } satisfies CachedMetaRecord);
    if (changed && record.memberId) {
      // Preserve the offline download; only an explicit verification pass restarts at the head.
      const cursor = meta.get(buildMetaKey(roomId, OFFLINE_SCOPE));
      cursor.onsuccess = () => {
        const offline = (cursor.result as CachedMetaRecord | undefined)?.offline;
        if (offline?.nextToken != null || offline?.exhausted || offline?.savedEvents)
          record.verification = {};
        save();
      };
    } else save();
  };
  await done;
  if (changed && isCacheStoreWriteLeaseCurrent(lease)) {
    notifyHistoryCacheChange(sessionId, { roomId, ids: [], accessChanged: true });
    void purgeRecallVectors(sessionId, roomId).catch(() => undefined);
  }
  return next;
}

const accessForGeneration = (row: CachedMetaRecord | undefined, generation?: string | null) => {
  const access = row?.recallAccess;
  return generation && access?.generation === generation ? access : undefined;
};

export type RecallObservation = {
  generation: string;
  ids: string[];
  verification?: RecallVerification;
  current: () => boolean;
};

/** Schedule receipts in the caller's transaction. Undefined means the grant was revoked. */
export const scheduleRecallReceipts = (
  meta: IDBObjectStore,
  roomId: string,
  { generation, ids, current, verification }: RecallObservation,
  complete: (ids?: string[], addedBytes?: number) => void
) => {
  const request = meta.get(buildMetaKey(roomId, ACCESS));
  request.onsuccess = () => {
    const row = request.result as CachedMetaRecord | undefined;
    const access = accessForGeneration(row, generation);
    if (!isCacheWritable() || !current() || !row || !access) {
      complete();
      return;
    }
    let pending = ids.length;
    let added = 0;
    const finish = () => {
      if (!isCacheWritable() || !current()) {
        meta.transaction.abort();
        return;
      }
      if (added || verification) {
        const receiptBytes = (access.receiptBytes ?? 0) + added;
        meta.put({
          ...row,
          recallAccess: { ...access, receiptBytes, ...(verification && { verification }) },
        });
      }
      adjustRecallBytes(meta.transaction, roomId, added);
      complete(ids, added);
    };
    if (!pending) finish();
    for (const id of ids) {
      const scope = receiptScope(id);
      const metaKey = buildMetaKey(roomId, scope);
      const lookup = meta.getKey(metaKey);
      lookup.onsuccess = () => {
        if (lookup.result === undefined) {
          const receipt = {
            metaKey,
            roomId,
            scope,
            recallGeneration: generation,
            updatedAt: Date.now(),
          } satisfies CachedMetaRecord;
          meta.put(receipt);
          added += receiptEncoder.encode(JSON.stringify(receipt)).length;
        }
        if (!--pending) finish();
      };
    }
  };
};

/** A Matrix page can commit without a grant, but cannot make recall complete. */
export const scheduleUnverifiedHistory = (
  meta: IDBObjectStore,
  roomId: string,
  changed: () => void
) => {
  const request = meta.get(buildMetaKey(roomId, ACCESS));
  request.onsuccess = () => {
    const row = request.result as CachedMetaRecord | undefined;
    if (!row?.recallAccess?.memberId || row.recallAccess.verification) return;
    meta.put({ ...row, recallAccess: { ...row.recallAccess, verification: {} } });
    changed();
  };
};

/** Only for authenticated sync. Downloaded pages commit receipts with the cache save. */
export async function recordRecallSync(
  sessionId: string,
  roomId: string,
  observation: RecallObservation | undefined
) {
  if (!isCacheWritable() || !observation?.ids.length || !observation.current()) return;
  const db = await open(sessionId);
  if (!isCacheWritable()) return;
  const txn = db.transaction([META_STORE, ROOM_LEDGER_STORE, EVENTS_STORE], 'readwrite');
  const done = transactionComplete(txn);
  let admitted: string[] | undefined;
  let bytes = 0;
  scheduleRecallReceipts(txn.objectStore(META_STORE), roomId, observation, (ids, added = 0) => {
    admitted = ids;
    bytes = added;
  });
  await done;
  if (bytes) maybeScheduleEvictionCheck(sessionId);
  if (admitted?.length) notifyHistoryCacheChange(sessionId, { roomId, ids: admitted });
}

/** Admit only IDs verified for the current generation, including across tabs. */
export async function filterRecallObservations(
  sessionId: string,
  roomId: string,
  generation: string | null,
  ids: readonly string[]
): Promise<ReadonlySet<string>> {
  if (!generation || !ids.length) return new Set();
  const meta = (await open(sessionId)).transaction(META_STORE).objectStore(META_STORE);
  return readRecallReceipts(meta, roomId, generation, ids);
}

async function readRecallReceipts(
  meta: IDBObjectStore,
  roomId: string,
  generation: string,
  ids: readonly string[]
): Promise<ReadonlySet<string>> {
  const [access, observed] = await Promise.all([
    requestResult<CachedMetaRecord | undefined>(meta.get(buildMetaKey(roomId, ACCESS))),
    Promise.all(
      [...new Set(ids)].map(async (id) => {
        const row = await requestResult<CachedMetaRecord | undefined>(
          meta.get(buildMetaKey(roomId, receiptScope(id)))
        );
        return row?.recallGeneration === generation ? id : undefined;
      })
    ),
  ]);
  if (!accessForGeneration(access, generation)) return new Set();
  return new Set(observed.filter((id): id is string => id !== undefined));
}

/** Read independent tombstones and any required receipts in the same snapshot. */
export async function readExactRecallEvidence(
  sessionId: string,
  roomId: string,
  ids: readonly string[],
  generation?: string
) {
  const db = await openCacheStore(sessionId, false);
  if (!db) return;
  const meta = db.transaction(META_STORE).objectStore(META_STORE);
  const [admitted, redacted] = await Promise.all([
    generation ? readRecallReceipts(meta, roomId, generation, ids) : new Set<string>(),
    new Promise<ReadonlySet<string>>((resolve, reject) =>
      loadKnownRedactedRelationEventIds(meta, roomId, new Set(ids), new Set(), resolve, reject)
    ),
  ]);
  return { admitted, redacted };
}

/** Pin the membership before starting an authenticated request, not after it returns. */
export async function captureRecallObservation(sessionId: string, mx: MatrixClient, room: Room) {
  let member = recallMembership(mx, room);
  const lease = captureCacheStoreWriteLease(sessionId, room.roomId);
  // Ordinary Matrix history does not require recall access. A failed bind supplies no evidence.
  const generation = member ? await bindRecallAccess(sessionId, mx, room).catch(() => null) : null;
  const leased = () => !isClientDeactivated(mx) && isCacheStoreWriteLeaseCurrent(lease);
  const current = () =>
    leased() &&
    (!member || (mx.getRoom(room.roomId) === room && recallMembership(mx, room) === member));
  return {
    current,
    generation,
    // A page may cross a join-to-join profile change, but must not create a new grant.
    settle: async () => {
      if (!generation) return current();
      if (!leased()) return false;
      const access = await readRecallAccess(sessionId, room.roomId, generation).catch(
        () => undefined
      );
      const active = recallMembership(mx, room);
      if (!access?.memberId || !active) return false;
      if (
        active !== member &&
        active.getId() !== access.memberId &&
        !isRecallProfileUpdate(active, access)
      )
        return false;
      member = active;
      return current();
    },
    forEvents: (
      events: readonly Pick<Partial<IEvent>, 'type' | 'event_id' | 'sender' | 'unsigned'>[],
      verification?: RecallVerification
    ): RecallObservation | undefined =>
      generation
        ? {
            generation,
            current,
            verification,
            ids: [...new Set(events.flatMap(collectRecallSourceIds))],
          }
        : undefined,
  };
}

const readRecallAccess = async (sessionId: string, roomId: string, generation: string | null) => {
  if (!generation) return undefined;
  const db = await open(sessionId);
  const meta = db.transaction(META_STORE).objectStore(META_STORE);
  const row = await requestResult<CachedMetaRecord | undefined>(
    meta.get(buildMetaKey(roomId, ACCESS))
  );
  return accessForGeneration(row, generation);
};

export const readRecallVerification = async (
  sessionId: string,
  roomId: string,
  generation: string | null
) => (await readRecallAccess(sessionId, roomId, generation))?.verification;

const coversHistory = (exhausted: boolean | undefined, hasGap: boolean) =>
  exhausted === true && !hasGap;

/** Offline and recall coverage are two views of one committed checkpoint snapshot. */
export async function readRoomHistoryCoverage(
  sessionId: string,
  roomId: string,
  generation?: string | null
) {
  const db = await open(sessionId);
  const meta = db.transaction(META_STORE).objectStore(META_STORE);
  const read = (scope: string) =>
    requestResult<CachedMetaRecord | undefined>(meta.get(buildMetaKey(roomId, scope)));
  const [room, offline, grant] = await Promise.all([
    read(ROOM_SCOPE),
    read(OFFLINE_SCOPE),
    generation ? read(ACCESS) : undefined,
  ]);
  const progress = offline?.offline ?? {};
  const hasGap = !!room?.tailDiscontinuity;
  const access = accessForGeneration(grant, generation);
  const verification = access?.verification;
  return {
    progress,
    hasGap,
    offlineComplete: coversHistory(progress.exhausted, hasGap),
    recallComplete: !!access && coversHistory((verification ?? progress).exhausted, hasGap),
    verificationGeneration:
      verification && !verification.exhausted ? access?.generation : undefined,
  };
}

/** Only take IDs from the authenticated input, never revisions merged in from the cache. */
const collectRecallSourceIds = (
  event: Pick<Partial<IEvent>, 'type' | 'event_id' | 'sender' | 'unsigned'>
) => {
  if (
    !matchesEnum(event.type, EventType.RoomMessage) &&
    !matchesEnum(event.type, EventType.RoomMessageEncrypted)
  )
    return [];
  return [event.event_id, getSameSenderBundledEdit(event)?.event_id].filter(
    (id): id is string => !!id && !id.startsWith('~')
  );
};
