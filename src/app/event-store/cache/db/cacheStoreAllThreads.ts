import type { ReplacementRevision } from '../../../matrix/eventRevision';
import type { ThreadSummaryInfo } from '../../../matrix/protocol/threadSummary';
import { isRecord } from '../../../lib/isRecord';
import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  subscribeCacheStoreRevocation,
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
  waitingIds?: string[];
  /** Wire sender and read facts only, never decrypted presentation. */
  senderId?: string;
  rootTs?: number;
  unread?: boolean;
  unreadReplyTs?: number;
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
  title?: ThreadSummaryInfo;
  root?: string;
  preview?: string;
  senderName?: string;
  rootEdit?: ReplacementRevision;
  replyEdit?: ReplacementRevision;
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
const userIds = (value: unknown) =>
  Array.isArray(value) ? (value as unknown[]).filter(isUserId) : [];
const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
const title = (value: unknown): ThreadSummaryInfo | undefined =>
  isRecord(value) && typeof value.summaryText === 'string'
    ? {
        summaryText: value.summaryText,
        eventId: isEventId(value.eventId) ? value.eventId : undefined,
        replacingEventId: isEventId(value.replacingEventId) ? value.replacingEventId : undefined,
        eventTs: isNumber(value.eventTs) ? value.eventTs : undefined,
        generatedTs: isNumber(value.generatedTs) ? value.generatedTs : undefined,
        messageCount: isNonnegative(value.messageCount) ? value.messageCount : undefined,
        isManual: value.isManual === true,
      }
    : undefined;

const replacement = (value: unknown): ReplacementRevision | undefined =>
  isRecord(value) && isEventId(value.eventId) && isNonnegative(value.ts)
    ? { eventId: value.eventId, ts: value.ts }
    : undefined;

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
  const waitingIds = Array.isArray(raw.waitingIds)
    ? (raw.waitingIds as unknown[]).filter(isEventId).slice(0, 2)
    : [];
  const pointer = {
    id,
    indexed,
    activity,
    ...(isEventId(raw.replyId) && { replyId: raw.replyId }),
    ...(isEventId(raw.titleId) && { titleId: raw.titleId }),
    ...(waitingIds.length > 0 && { waitingIds }),
    ...(isUserId(raw.senderId) && { senderId: raw.senderId }),
    ...(isNonnegative(raw.rootTs) && { rootTs: raw.rootTs }),
    ...(typeof raw.unread === 'boolean' && { unread: raw.unread }),
    ...(isNonnegative(raw.unreadReplyTs) && { unreadReplyTs: raw.unreadReplyTs }),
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
      people: userIds(p.people),
      participants: userIds(p.participants),
      repliers: userIds(p.repliers),
      title: title(p.title),
      root: text(p.root),
      preview: text(p.preview),
      senderName: text(p.senderName),
      rootEdit: replacement(p.rootEdit),
      replyEdit: replacement(p.replyEdit),
    },
  };
};

const hasPlaintext = (fact: unknown) => isRecord(fact) && 'presentation' in fact;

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
          panels: (columns.panels as unknown[]).slice(0, 5).flatMap((panel) =>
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
                        ? panel.limit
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
  { id, replyId, titleId, waitingIds, presentation }: AllThreadsFact,
  has: (eventId: string) => boolean
) =>
  has(id) ||
  (!!replyId && has(replyId)) ||
  (!!titleId && has(titleId)) ||
  waitingIds?.some(has) === true ||
  (!!presentation?.rootEdit && has(presentation.rootEdit.eventId)) ||
  (!!presentation?.replyEdit && has(presentation.replyEdit.eventId)) ||
  (!!presentation?.title?.eventId && has(presentation.title.eventId)) ||
  (!!presentation?.title?.replacingEventId && has(presentation.title.replacingEventId));

// Event removal must fence already captured checkpoint writes without revoking the engine's
// independent room/history writers. The IDB removal then filters the same room record.
const mutations = new Map<string, number>();
const subscribers = new Map<string, Set<() => void>>();
export const subscribeAllThreadsInvalidation = (sessionId: string, notify: () => void) => {
  const listeners = subscribers.get(sessionId) ?? new Set<() => void>();
  subscribers.set(sessionId, listeners);
  listeners.add(notify);
  const stop = subscribeCacheStoreRevocation(sessionId, notify);
  return () => {
    stop();
    listeners.delete(notify);
    if (!listeners.size) subscribers.delete(sessionId);
  };
};
const mutationKey = (sessionId: string, roomId: string) => JSON.stringify([sessionId, roomId]);
export const captureAllThreadsWriteLease = (sessionId: string, roomId: string) => {
  const key = mutationKey(sessionId, roomId);
  return {
    ...captureCacheStoreWriteLease(sessionId, roomId),
    checkpointRevision: mutations.get(key) ?? 0,
  };
};
export const countAllThreadsWriteLeaseRevocations = (
  lease: ReturnType<typeof captureAllThreadsWriteLease>
) =>
  (mutations.get(mutationKey(lease.sessionId, lease.roomId!)) ?? 0) -
  lease.checkpointRevision +
  Number(!isCacheStoreWriteLeaseCurrent(lease));
export const isAllThreadsWriteLeaseCurrent = (
  lease: ReturnType<typeof captureAllThreadsWriteLease>
) => countAllThreadsWriteLeaseRevocations(lease) === 0;

/** Part of the existing event removal transaction, including removal of bundled relations. */
export const removeAllThreadsFactsForEvents = (
  meta: IDBObjectStore,
  sessionId: string,
  roomId: string,
  ids: ReadonlySet<string>
) => {
  if (!ids.size) return;
  // Revoke at the transaction boundary. A write that already made it to IDB is scrubbed here;
  // a new reader under a fresh lease is ordered after this transaction.
  const mutation = mutationKey(sessionId, roomId);
  mutations.set(mutation, (mutations.get(mutation) ?? 0) + 1);
  subscribers.get(sessionId)?.forEach((notify) => notify());
  const key = buildMetaKey(roomId, ALL_THREADS_CHECKPOINT_SCOPE);
  const get = meta.get(key);
  get.onsuccess = () => {
    const row = get.result as CachedMetaRecord | undefined;
    if (row?.allThreads?.v !== 2 || !Array.isArray(row.allThreads.facts)) return;
    const facts = normalizeFacts(row.allThreads.facts, false).filter(
      (fact) => !allThreadsFactReferences(fact, (id) => ids.has(id))
    );
    if (!facts.length) meta.delete(key);
    else if (facts.length !== row.allThreads.facts.length)
      meta.put({ ...row, allThreads: { v: 2, facts } });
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
      row.allThreads?.v === 2
      ? row.allThreads
      : undefined;
  };
  leases.forEach((lease, id) => {
    if (!isRoomId(id) || !isAllThreadsWriteLeaseCurrent(lease)) return;
    const row = read(id);
    if (!row) return;
    const encrypted = isEncryptedRoom(sessionId, id);
    facts.set(id, normalizeFacts(row.facts, encrypted));
    if (encrypted && Array.isArray(row.facts) && (row.facts as unknown[]).some(hasPlaintext))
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
        const allThreads = value();
        if (allThreads.facts?.length === 0) {
          store.delete(buildMetaKey(roomId, ALL_THREADS_CHECKPOINT_SCOPE));
          return true;
        }
        store.put({
          roomId,
          scope: ALL_THREADS_CHECKPOINT_SCOPE,
          metaKey: buildMetaKey(roomId, ALL_THREADS_CHECKPOINT_SCOPE),
          updatedAt: Date.now(),
          allThreads,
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
    () => ({ v: 2, facts: normalizeFacts(facts, isEncryptedRoom(lease.sessionId, lease.roomId!)) }),
    () => isAllThreadsWriteLeaseCurrent(lease) && (canWrite?.() ?? true)
  );

export const saveAllThreadsLocation = (lease: CacheStoreWriteLease, location: AllThreadsLocation) =>
  write(lease, () => ({ v: 2, location: normalizeLocation(location) }));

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
        !(row.allThreads.facts as unknown[]).some(hasPlaintext)
      )
        return;
      store.put({
        ...row,
        allThreads: { v: 2, facts: normalizeFacts(row.allThreads.facts, true) },
      });
    },
    lease
  ).catch((error: unknown) => reportCacheWriteError('allThreadsCheckpoint.scrub', error));
};
