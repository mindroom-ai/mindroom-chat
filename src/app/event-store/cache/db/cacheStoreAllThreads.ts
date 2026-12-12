import { isRecord } from '../../../lib/isRecord';
import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import { isEncryptedRoom } from './cacheStoreEncryptedRooms';
import { readMetaRecords, updateMetaRecord } from './cacheStoreMeta';
import { buildMetaKey, type CachedMetaRecord } from './cacheStoreSchema';

export const ALL_THREADS_CHECKPOINT_SCOPE = '__allThreads';
export const ALL_THREADS_LOCATION_ROOM = '__allThreadsLocation';
export const THREAD_CATALOGUE_LIMIT = 5000;

export type AllThreadsPointer = {
  id: string;
  indexed: boolean;
  activity: number;
  replyId?: string;
  titleId?: string;
};
export type AllThreadsPresentation = {
  rootTs?: number;
  rootSender?: string;
  replyCount: number;
  messageCount: number;
  unread: boolean;
  involved: boolean;
  forUser: boolean;
  latestTs?: number;
  latestSender?: string;
  people: string[];
  participants: string[];
  repliers: string[];
  title?: string;
  root?: string;
  preview?: string;
  senderName?: string;
  /** IDs of events actually contributing to presentation, including replacements. */
  sources: string[];
};
export type AllThreadsFact = AllThreadsPointer & { presentation?: AllThreadsPresentation };
export type AllThreadsLocation = {
  scrollTop: number;
  columns?: { left: number; panels: { id: string; top: number; limit?: number }[] };
  anchors: { roomId: string; rootId: string; offset: number }[];
};

const isEventId = (id: unknown): id is string =>
  typeof id === 'string' && id.startsWith('$') && id.length > 1 && !id.includes('\0');
const isRoomId = (id: unknown): id is string =>
  typeof id === 'string' && id.startsWith('!') && !/[|\0]/.test(id);
const isUserId = (id: unknown): id is string =>
  typeof id === 'string' && id.startsWith('@') && !id.includes('\0');
const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const isNonnegative = (value: unknown): value is number => isNumber(value) && value >= 0;
const stringList = (value: unknown, check: (id: unknown) => id is string, max: number) =>
  Array.isArray(value) ? (value as unknown[]).filter(check).slice(0, max) : [];
const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 2048) : undefined);

// Allowlist the wire shape on BOTH sides of the boundary. This row must never acquire a whole
// ThreadRecord, a raw Matrix event, encrypted preview text, or thread-history coverage flags.
const normalizeFact = (raw: unknown, pointersOnly: boolean): AllThreadsFact | undefined => {
  if (
    !isRecord(raw) ||
    !isEventId(raw.id) ||
    typeof raw.indexed !== 'boolean' ||
    !isNonnegative(raw.activity)
  )
    return undefined;
  const { id, indexed, activity, presentation: p } = raw;
  const pointer = {
    id,
    indexed,
    activity,
    ...(isEventId(raw.replyId) && { replyId: raw.replyId }),
    ...(isEventId(raw.titleId) && { titleId: raw.titleId }),
  };
  if (pointersOnly || !isRecord(p)) return pointer;
  if (
    !isNonnegative(p.replyCount) ||
    !isNonnegative(p.messageCount) ||
    typeof p.unread !== 'boolean' ||
    typeof p.involved !== 'boolean' ||
    typeof p.forUser !== 'boolean'
  )
    return undefined;
  return {
    ...pointer,
    presentation: {
      replyCount: p.replyCount,
      messageCount: p.messageCount,
      unread: p.unread,
      involved: p.involved,
      forUser: p.forUser,
      rootTs: isNonnegative(p.rootTs) ? p.rootTs : undefined,
      latestTs: isNonnegative(p.latestTs) ? p.latestTs : undefined,
      rootSender: isUserId(p.rootSender) ? p.rootSender : undefined,
      latestSender: isUserId(p.latestSender) ? p.latestSender : undefined,
      people: stringList(p.people, isUserId, 100),
      participants: stringList(p.participants, isUserId, 3),
      repliers: stringList(p.repliers, isUserId, 3),
      title: text(p.title),
      root: text(p.root),
      preview: text(p.preview),
      senderName: text(p.senderName),
      sources: stringList(p.sources, isEventId, 16),
    },
  };
};

const normalizeFacts = (raw: unknown, pointersOnly: boolean): AllThreadsFact[] => {
  const facts = new Map<string, AllThreadsFact>();
  if (Array.isArray(raw))
    for (const item of (raw as unknown[]).slice(0, THREAD_CATALOGUE_LIMIT)) {
      const fact = normalizeFact(item, pointersOnly);
      if (fact) facts.set(fact.id, fact);
    }
  return [...facts.values()];
};

const COLUMN_IDS = ['working', 'needsYou', 'later', 'quiet', 'done'];

const normalizeLocation = (raw: unknown): AllThreadsLocation | undefined => {
  if (!isRecord(raw) || !isNonnegative(raw.scrollTop) || !Array.isArray(raw.anchors))
    return undefined;
  const { columns } = raw;
  return {
    scrollTop: raw.scrollTop,
    ...(isRecord(columns) &&
      isNumber(columns.left) &&
      Array.isArray(columns.panels) && {
        columns: {
          left: columns.left,
          panels: (columns.panels as unknown[])
            .slice(0, 5)
            .flatMap((panel) =>
              isRecord(panel) &&
              typeof panel.id === 'string' &&
              COLUMN_IDS.includes(panel.id) &&
              isNonnegative(panel.top)
                ? [
                    {
                      id: panel.id,
                      top: panel.top,
                      limit:
                        isNonnegative(panel.limit) && Number.isInteger(panel.limit)
                          ? Math.min(THREAD_CATALOGUE_LIMIT, panel.limit)
                          : undefined,
                    },
                  ]
                : []
            ),
        },
      }),
    anchors: (raw.anchors as unknown[])
      .slice(0, THREAD_CATALOGUE_LIMIT)
      .flatMap((anchor) =>
        isRecord(anchor) &&
        isRoomId(anchor.roomId) &&
        isEventId(anchor.rootId) &&
        isNumber(anchor.offset)
          ? [{ roomId: anchor.roomId, rootId: anchor.rootId, offset: anchor.offset }]
          : []
      ),
  };
};

export const allThreadsFactReferences = (
  { id, replyId, titleId, presentation }: AllThreadsFact,
  ids: ReadonlySet<string>
) =>
  ids.has(id) ||
  (!!replyId && ids.has(replyId)) ||
  (!!titleId && ids.has(titleId)) ||
  presentation?.sources.some((source) => ids.has(source)) === true;

// Event removal must fence already captured checkpoint writes without revoking the engine's
// independent room/history writers. The IDB removal then filters the same room record.
const mutations = new Map<string, number>();
const mutationKey = (sessionId: string, roomId: string) => JSON.stringify([sessionId, roomId]);
export const noteAllThreadsEventRemoval = (sessionId: string, roomId: string) => {
  const key = mutationKey(sessionId, roomId);
  mutations.set(key, (mutations.get(key) ?? 0) + 1);
};
export const captureAllThreadsWriteLease = (sessionId: string, roomId: string) => {
  const key = mutationKey(sessionId, roomId);
  return {
    ...captureCacheStoreWriteLease(sessionId, roomId),
    checkpointRevision: mutations.get(key) ?? 0,
  };
};
const isCheckpointCurrent = (lease: ReturnType<typeof captureAllThreadsWriteLease>) =>
  isCacheStoreWriteLeaseCurrent(lease) &&
  lease.checkpointRevision === (mutations.get(mutationKey(lease.sessionId, lease.roomId!)) ?? 0);

/** Part of the existing event removal transaction, including removal of bundled relations. */
export const removeAllThreadsFactsForEvents = (
  meta: IDBObjectStore,
  roomId: string,
  ids: ReadonlySet<string>
) => {
  if (!ids.size) return;
  const key = buildMetaKey(roomId, ALL_THREADS_CHECKPOINT_SCOPE);
  const get = meta.get(key);
  get.onsuccess = () => {
    const row = get.result as CachedMetaRecord | undefined;
    if (row?.allThreads?.v !== 1 || !Array.isArray(row.allThreads.facts)) return;
    const facts = normalizeFacts(row.allThreads.facts, false).filter(
      (fact) => !allThreadsFactReferences(fact, ids)
    );
    if (facts.length !== row.allThreads.facts.length)
      meta.put({ ...row, allThreads: { v: 1, facts } });
  };
};

export const loadAllThreadsCheckpoint = async (sessionId: string, roomIds: readonly string[]) => {
  const facts = new Map<string, AllThreadsFact[]>();
  const leases = new Map(roomIds.map((id) => [id, captureAllThreadsWriteLease(sessionId, id)]));
  const sessionLease = captureCacheStoreWriteLease(sessionId);
  const rows = await readMetaRecords(
    sessionId,
    [...leases.keys(), ALL_THREADS_LOCATION_ROOM],
    ALL_THREADS_CHECKPOINT_SCOPE
  ).catch(() => new Map<string, CachedMetaRecord>());
  const read = (id: string) => {
    const row = rows.get(id);
    return row?.roomId === id &&
      row.scope === ALL_THREADS_CHECKPOINT_SCOPE &&
      row.metaKey === buildMetaKey(id, row.scope) &&
      row.allThreads?.v === 1
      ? row.allThreads
      : undefined;
  };
  leases.forEach((lease, id) => {
    if (!isRoomId(id) || !isCheckpointCurrent(lease)) return;
    const row = read(id);
    if (!row) return;
    const encrypted = isEncryptedRoom(sessionId, id);
    facts.set(id, normalizeFacts(row.facts, encrypted));
    if (encrypted && Array.isArray(row.facts) && row.facts.some((fact) => fact.presentation))
      void scrubAllThreadsPlaintext(sessionId, id);
  });
  return {
    facts,
    location: isCacheStoreWriteLeaseCurrent(sessionLease)
      ? normalizeLocation(read(ALL_THREADS_LOCATION_ROOM)?.location)
      : undefined,
  };
};

const write = async (
  lease: CacheStoreWriteLease,
  value: () => NonNullable<CachedMetaRecord['allThreads']>,
  canWrite = () => true
) => {
  if (!isCacheWritable() || !isCacheStoreWriteLeaseCurrent(lease) || !lease.roomId) return false;
  const { sessionId, roomId } = lease;
  try {
    return await updateMetaRecord(
      sessionId,
      roomId,
      ALL_THREADS_CHECKPOINT_SCOPE,
      (_previous, store) => {
        if (!isCacheWritable() || !canWrite()) return false;
        store.put({
          roomId,
          scope: ALL_THREADS_CHECKPOINT_SCOPE,
          metaKey: buildMetaKey(roomId, ALL_THREADS_CHECKPOINT_SCOPE),
          updatedAt: Date.now(),
          allThreads: value(),
        } satisfies CachedMetaRecord);
        return true;
      },
      lease
    );
  } catch (error) {
    if (isCacheStoreWriteLeaseCurrent(lease)) reportCacheWriteError('allThreadsCheckpoint', error);
    return false;
  }
};

export const saveAllThreadsFacts = (
  lease: ReturnType<typeof captureAllThreadsWriteLease>,
  facts: readonly AllThreadsFact[],
  canWrite?: () => boolean
) =>
  write(
    lease,
    () => ({ v: 1, facts: normalizeFacts(facts, isEncryptedRoom(lease.sessionId, lease.roomId!)) }),
    () => isCheckpointCurrent(lease) && (canWrite?.() ?? true)
  );

export const saveAllThreadsLocation = (lease: CacheStoreWriteLease, location: AllThreadsLocation) =>
  write(lease, () => ({ v: 1, location: normalizeLocation(location) }));

/** Encryption is permanent; drop an earlier plaintext catalogue even when saves are disabled. */
export const scrubAllThreadsPlaintext = async (sessionId: string, roomId: string) => {
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  await updateMetaRecord(
    sessionId,
    roomId,
    ALL_THREADS_CHECKPOINT_SCOPE,
    (row, store) => {
      if (
        !Array.isArray(row?.allThreads?.facts) ||
        !row.allThreads.facts.some((fact) => fact?.presentation)
      )
        return;
      store.put({
        ...row,
        allThreads: { v: 1, facts: normalizeFacts(row.allThreads.facts, true) },
      });
    },
    lease
  ).catch((error: unknown) => reportCacheWriteError('allThreadsCheckpoint.scrub', error));
};
