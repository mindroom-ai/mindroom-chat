import type { ColumnViewport } from '../../../ui/scrollAnchorMemory';
import type { ReplacementRevision } from '../../../matrix/eventRevision';
import type { ThreadReplyBoundary } from '../../../matrix/client/threadReplyCounts';
import type { ThreadSummaryInfo } from '../../../matrix/protocol/threadSummary';
import { isRecord } from '../../../lib/isRecord';
import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  captureCacheStoreWriteLease,
  getCacheStoreRevocationVersion,
  isCacheStoreWriteLeaseCurrent,
  openCacheStore,
  subscribeCacheStoreRevocation,
  roomLeaseKey,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import { isEncryptedRoom } from './cacheStoreEncryptedRooms';
import {
  loadKnownRedactedRelationEventIds,
  readMetaRecords,
  updateMetaRecord,
} from './cacheStoreMeta';
import { transactionComplete } from './cacheStorePages';
import { buildMetaKey, META_STORE, type CachedMetaRecord } from './cacheStoreSchema';

const SCOPE = '__allThreads';
export { SCOPE as ALL_THREADS_CHECKPOINT_SCOPE };
export const ALL_THREADS_LOCATION_ROOM = '__allThreadsLocation';
export const THREAD_CATALOGUE_LIMIT = 5000;

type AllThreadsPointer = {
  id: string;
  indexed: boolean;
  activity: number;
  replyId?: string;
  replyTs?: number;
  /** A confirmed reply with the session viewer as its wire sender. */
  ownReplyId?: string;
  titleId?: string;
  titleTs?: number;
  waitingIds?: string[];
  rootEdit?: ReplacementRevision;
  replyEdit?: ReplacementRevision;
  titleEditId?: string;
  replyCount?: number;
  /** Confirmed count boundary and optional positive wire participation; true when undated. */
  confirmedCount?: (ThreadReplyBoundary & { viewerParticipated?: true }) | true;
  /** Wire sender and read facts only, never decrypted presentation. */
  senderId?: string;
  rootTs?: number;
  /** The root and the newest unread reply can be read or removed independently. */
  unread?: boolean;
  unreadReply?: Required<ThreadReplyBoundary>;
};
type AllThreadsPresentation = {
  involved: boolean;
  forUser: boolean;
  /** A missing reply that proves involvement, or attribution from the named trusted agent. */
  replyParticipation?: { eventId: string; agentId?: string; senderId?: string };
  latestSender?: string;
  people: string[];
  participants: string[];
  title?: ThreadSummaryInfo;
  root?: string;
  /** A folded caption supplies the root text independently of the latest real reply. */
  caption?: { eventId: string; edit?: ReplacementRevision };
  preview?: string;
  senderName?: string;
};
export type AllThreadsFact = AllThreadsPointer & { presentation?: AllThreadsPresentation };
export type AllThreadsLocation = {
  scrollTop: number;
  columns?: ColumnViewport;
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
const eventIds = (value: unknown, max: number) =>
  Array.isArray(value) ? (value as unknown[]).filter(isEventId).slice(0, max) : [];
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

const datedEvent = (value: unknown) =>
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
  const { id, indexed, activity, presentation: p, replyCount, senderId, rootTs, unread } = raw;
  const waitingIds = eventIds(raw.waitingIds, 2);
  const rootEdit = datedEvent(raw.rootEdit);
  const replyEdit = datedEvent(raw.replyEdit);
  const unreadReply = datedEvent(raw.unreadReply);
  const point = raw.confirmedCount;
  const confirmedCount =
    isRecord(point) && isNonnegative(point.ts)
      ? {
          ts: point.ts,
          ...(isEventId(point.eventId) && { eventId: point.eventId }),
          ...(point.viewerParticipated === true &&
            isNonnegative(replyCount) &&
            replyCount > 0 && {
              viewerParticipated: true as const,
            }),
        }
      : point === true;
  const pointer: AllThreadsPointer = {
    id,
    indexed,
    activity,
    ...(isEventId(raw.replyId) && {
      replyId: raw.replyId,
      replyTs: isNonnegative(raw.replyTs) ? raw.replyTs : undefined,
    }),
    ...(isEventId(raw.ownReplyId) && raw.ownReplyId !== id && { ownReplyId: raw.ownReplyId }),
    ...(isEventId(raw.titleId) && {
      titleId: raw.titleId,
      titleTs: isNonnegative(raw.titleTs) ? raw.titleTs : undefined,
    }),
    ...(waitingIds.length > 0 && { waitingIds }),
    ...(rootEdit && { rootEdit }),
    ...(replyEdit && { replyEdit }),
    ...(isEventId(raw.titleEditId) && { titleEditId: raw.titleEditId }),
    ...(isNonnegative(replyCount) && { replyCount }),
    ...(isNonnegative(replyCount) && confirmedCount && { confirmedCount }),
    ...(isUserId(senderId) && { senderId }),
    ...(isNonnegative(rootTs) && { rootTs }),
    ...(typeof unread === 'boolean' && { unread }),
    ...(unreadReply && unreadReply.eventId !== id && { unreadReply }),
  };
  if (!isRecord(p)) return pointer;
  if (
    !isNonnegative(pointer.replyCount) ||
    typeof pointer.unread !== 'boolean' ||
    typeof p.involved !== 'boolean' ||
    typeof p.forUser !== 'boolean'
  )
    return pointersOnly ? pointer : undefined;
  const caption = isRecord(p.caption) ? p.caption : undefined;
  const edit = datedEvent(caption?.edit);
  const source =
    caption && isEventId(caption.eventId) && (caption.edit === undefined || edit)
      ? { eventId: caption.eventId, edit }
      : undefined;
  return {
    ...pointer,
    presentation: {
      involved: p.involved,
      forUser: p.forUser,
      replyParticipation:
        isRecord(p.replyParticipation) &&
        isEventId(p.replyParticipation.eventId) &&
        p.replyParticipation.eventId !== id &&
        (p.replyParticipation.agentId === undefined || isUserId(p.replyParticipation.agentId))
          ? {
              eventId: p.replyParticipation.eventId,
              agentId: p.replyParticipation.agentId,
              senderId: isUserId(p.replyParticipation.senderId)
                ? p.replyParticipation.senderId
                : undefined,
            }
          : undefined,
      latestSender: isUserId(p.latestSender) ? p.latestSender : undefined,
      people: userIds(p.people),
      participants: userIds(p.participants),
      title: title(p.title),
      root: p.caption === undefined || source ? text(p.root) : undefined,
      caption: source,
      preview: text(p.preview),
      senderName: text(p.senderName),
    },
  };
};

const hasPlaintextFacts = (value: unknown) =>
  Array.isArray(value) &&
  (value as unknown[]).some((fact) => isRecord(fact) && 'presentation' in fact);

const normalizeFacts = (raw: unknown, pointersOnly: boolean): AllThreadsFact[] => {
  const facts = new Map<string, AllThreadsFact>();
  if (Array.isArray(raw))
    for (const item of (raw as unknown[]).slice(0, THREAD_CATALOGUE_LIMIT)) {
      const fact = normalizeFact(item, pointersOnly);
      if (fact) facts.set(fact.id, fact);
    }
  return [...facts.values()];
};

const pointerOnly = ({ presentation: _presentation, ...pointer }: AllThreadsFact) => pointer;

const COLUMN_IDS = ['working', 'needsYou', 'later', 'quiet', 'done'];
const normalizeColumns = (value: unknown): ColumnViewport | undefined => {
  if (!isRecord(value) || !isNumber(value.left) || !Array.isArray(value.panels)) return;
  const panels: ColumnViewport['panels'] = [];
  for (const panel of (value.panels as unknown[]).slice(0, COLUMN_IDS.length)) {
    if (!isRecord(panel)) continue;
    const { id, top, limit } = panel;
    if (typeof id === 'string' && COLUMN_IDS.includes(id) && isNonnegative(top)) {
      panels.push({
        id,
        top,
        limit: isNonnegative(limit) && Number.isInteger(limit) ? limit : undefined,
      });
    }
  }
  return { left: value.left, panels };
};

const normalizeLocation = (raw: unknown): AllThreadsLocation | undefined => {
  if (!isRecord(raw) || !isNonnegative(raw.scrollTop) || !Array.isArray(raw.anchors)) return;
  const anchors: AllThreadsLocation['anchors'] = [];
  for (const anchor of (raw.anchors as unknown[]).slice(0, THREAD_CATALOGUE_LIMIT)) {
    if (!isRecord(anchor)) continue;
    const { roomId, rootId, offset } = anchor;
    if (isRoomId(roomId) && isEventId(rootId) && isNumber(offset))
      anchors.push({ roomId, rootId, offset });
  }
  const columns = normalizeColumns(raw.columns);
  return { scrollTop: raw.scrollTop, anchors, ...(columns && { columns }) };
};

const factEventIds = ({
  id,
  replyId,
  unreadReply,
  ownReplyId,
  titleId,
  waitingIds,
  rootEdit,
  replyEdit,
  confirmedCount,
  titleEditId,
  presentation,
}: AllThreadsFact) =>
  [
    id,
    replyId,
    unreadReply?.eventId,
    ownReplyId,
    titleId,
    ...(waitingIds ?? []),
    rootEdit?.eventId,
    replyEdit?.eventId,
    typeof confirmedCount === 'object' ? confirmedCount.eventId : undefined,
    titleEditId,
    presentation?.caption?.eventId,
    presentation?.caption?.edit?.eventId,
    presentation?.replyParticipation?.eventId,
    presentation?.title?.eventId,
    presentation?.title?.replacingEventId,
  ].filter((id): id is string => id !== undefined);

/** A removed root loses its card; dependent events only lose the facts they supplied. */
export const scrubAllThreadsFact = (
  fact: AllThreadsFact,
  removed: (id: string) => boolean
): AllThreadsFact | undefined => {
  if (removed(fact.id)) return undefined;
  if (!factEventIds(fact).some(removed)) return fact;
  const gone = (id?: string) => id !== undefined && removed(id);
  const next = { ...fact };
  const rootChanged = gone(fact.rootEdit?.eventId);
  const replyGone = gone(fact.replyId);
  const replyChanged = replyGone || gone(fact.replyEdit?.eventId);
  const title = fact.presentation?.title;
  const titleGone = gone(fact.titleId) || gone(title?.eventId);
  const titleChanged = titleGone || gone(fact.titleEditId) || gone(title?.replacingEventId);
  if (rootChanged) delete next.rootEdit;
  if (replyGone) delete next.replyId;
  if (replyChanged) {
    delete next.replyTs;
    delete next.replyEdit;
  }
  if (gone(fact.unreadReply?.eventId)) delete next.unreadReply;
  if (titleGone) delete next.titleId;
  if (titleChanged) {
    delete next.titleTs;
    delete next.titleEditId;
  }
  const counted = typeof fact.confirmedCount === 'object' ? fact.confirmedCount : undefined;
  const source = fact.presentation?.replyParticipation?.eventId;
  const participationGone = gone(source);
  if (gone(fact.ownReplyId)) {
    delete next.ownReplyId;
    if (counted?.viewerParticipated)
      next.confirmedCount = { ts: counted.ts, eventId: counted.eventId };
  }
  const countedGone = !!counted && gone(counted.eventId);
  if (countedGone && fact.replyCount !== undefined) {
    next.confirmedCount = { ts: counted.ts };
    next.replyCount = Math.max(0, fact.replyCount - 1);
  }
  if (
    (replyChanged && fact.activity === fact.replyTs) ||
    (titleChanged && fact.activity === fact.titleTs) ||
    (rootChanged && fact.activity === fact.rootEdit?.ts) ||
    (countedGone && fact.activity === counted?.ts)
  )
    next.activity = Math.max(next.rootTs ?? 0, next.replyTs ?? 0, next.rootEdit?.ts ?? 0);
  if (fact.waitingIds) {
    const waiting = fact.waitingIds.filter((id) => !gone(id));
    if (waiting.length) next.waitingIds = waiting;
    else delete next.waitingIds;
  }
  if (fact.presentation) {
    const p = { ...fact.presentation };
    if (
      participationGone ||
      (replyChanged && source === fact.replyId) ||
      (titleChanged && source === fact.titleId)
    )
      delete p.replyParticipation;
    const captionGone = gone(p.caption?.eventId);
    if (captionGone && p.caption?.eventId !== counted?.eventId && next.replyCount !== undefined)
      next.replyCount = Math.max(0, next.replyCount - 1);
    if (captionGone || (rootChanged && !p.caption)) {
      delete p.root;
      delete p.caption;
    } else if (p.caption && gone(p.caption.edit?.eventId)) {
      // The edit supplied the text, but the original caption is still part of the send.
      delete p.root;
      p.caption = { eventId: p.caption.eventId };
    }
    if (rootChanged) {
      p.involved = false;
      p.forUser = false;
    }
    if (replyChanged) delete p.preview;
    const removedSender = participationGone
      ? fact.presentation.replyParticipation?.senderId
      : undefined;
    if (replyGone || removedSender) {
      const independent = (id: string) =>
        id === fact.senderId ||
        ((!replyGone || id !== p.latestSender) &&
          (id !== removedSender || (!replyGone && id === p.latestSender && !!fact.replyId)));
      p.people = p.people.filter(independent);
      p.participants = p.participants.filter(independent);
    }
    if (replyGone) {
      delete p.latestSender;
      delete p.senderName;
    }
    if (titleChanged) delete p.title;
    next.presentation = p;
  }
  return next;
};

const scrubFacts = (facts: AllThreadsFact[], ids: ReadonlySet<string>) =>
  ids.size ? facts.flatMap((fact) => scrubAllThreadsFact(fact, (id) => ids.has(id)) ?? []) : facts;

// Removal revisions order reads and writes without revoking unrelated cache writers. A room
// clear replaces this evidence; it can never reauthorize a snapshot taken before the clear.
const roomFences = new Map<
  string,
  { lease: CacheStoreWriteLease; removed: Set<string>; version: number; discarded: boolean }
>();
const roomFence = (lease: CacheStoreWriteLease, roomId: string) => {
  const key = roomLeaseKey(lease.sessionId, roomId);
  const current = roomFences.get(key);
  if (current && !current.discarded && isCacheStoreWriteLeaseCurrent(current.lease)) return current;
  const next = { lease, removed: new Set<string>(), version: 0, discarded: false };
  if (isCacheStoreWriteLeaseCurrent(lease)) roomFences.set(key, next);
  return next;
};
const versions = new Map<string, number>();
const subscribers = new Map<string, Set<() => void>>();
export const getAllThreadsRevision = (sessionId: string) =>
  `${getCacheStoreRevocationVersion(sessionId)}:${versions.get(sessionId) ?? 0}`;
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
export const captureAllThreadsWriteLease = (sessionId: string, roomId: string) => {
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  const fence = roomFence(lease, roomId);
  return { ...lease, roomId, fence, version: fence.version };
};

const notifyRemoval = (sessionId: string) => {
  versions.set(sessionId, (versions.get(sessionId) ?? 0) + 1);
  subscribers.get(sessionId)?.forEach((notify) => notify());
};

/** Leaving a room invalidates its reopen facts, not the user's other offline data. */
export const discardAllThreadsRoom = async (sessionId: string, roomId: string) => {
  roomFence(captureCacheStoreWriteLease(sessionId, roomId), roomId).discarded = true;
  // Queue before notifying readers. Unlike a save, a removal must survive engine shutdown.
  const removal = openCacheStore(sessionId).then((db) => {
    if (!db) return undefined;
    const txn = db.transaction(META_STORE, 'readwrite');
    txn.objectStore(META_STORE).delete(buildMetaKey(roomId, SCOPE));
    return transactionComplete(txn);
  });
  notifyRemoval(sessionId);
  await removal.catch((error) => reportCacheWriteError('allThreadsCheckpoint.discard', error));
};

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
  const fence = roomFence(captureCacheStoreWriteLease(sessionId, roomId), roomId);
  ids.forEach((id) => fence.removed.add(id));
  fence.version++;
  notifyRemoval(sessionId);
  const key = buildMetaKey(roomId, SCOPE);
  const get = meta.get(key);
  get.onsuccess = () => {
    const row = get.result as CachedMetaRecord | undefined;
    if (row?.allThreads?.v !== 2 || !Array.isArray(row.allThreads.facts)) return;
    const encrypted = isEncryptedRoom(sessionId, roomId);
    const before = normalizeFacts(row.allThreads.facts, encrypted);
    const facts = scrubFacts(before, ids);
    if (!facts.length) meta.delete(key);
    else if (facts.length !== before.length || facts.some((fact, i) => fact !== before[i]))
      meta.put({
        ...row,
        allThreads: { v: 2, facts: encrypted ? facts.map(pointerOnly) : facts },
      });
  };
};

const checkpoint = (row: CachedMetaRecord | undefined, id: string) =>
  row?.roomId === id &&
  row.scope === SCOPE &&
  row.metaKey === buildMetaKey(id, SCOPE) &&
  row.allThreads?.v === 2
    ? row.allThreads
    : undefined;

export const loadAllThreadsCheckpoint = async (sessionId: string, roomIds: readonly string[]) => {
  const facts = new Map<string, AllThreadsFact[]>();
  const leases = new Map(
    roomIds.filter(isRoomId).map((id) => [id, captureAllThreadsWriteLease(sessionId, id)])
  );
  const locationId = ALL_THREADS_LOCATION_ROOM;
  const locationLease = captureCacheStoreWriteLease(sessionId, locationId);
  const read = (id: string, row: CachedMetaRecord, store: IDBObjectStore) => {
    const data = checkpoint(row, id);
    const lease = leases.get(id);
    if (data && lease) readFacts(store, lease, data.facts, (valid) => facts.set(id, valid));
  };
  // Only a completed read can authorize replacing the room's catalogue, even with no rows.
  const rows = await readMetaRecords(sessionId, [...leases.keys(), locationId], SCOPE, read);
  leases.forEach((lease, id) => {
    const loaded = facts.get(id);
    const valid = loaded && scrubFacts(loaded, lease.fence.removed);
    if (lease.fence.discarded || !isCacheStoreWriteLeaseCurrent(lease)) {
      facts.delete(id);
      return;
    }
    const encrypted = isEncryptedRoom(sessionId, id);
    if (encrypted && hasPlaintextFacts(checkpoint(rows.get(id), id)?.facts))
      void scrubAllThreadsPlaintext(sessionId, id);
    if (valid?.length) facts.set(id, encrypted ? valid.map(pointerOnly) : valid);
    else facts.delete(id);
  });
  return {
    facts,
    location: isCacheStoreWriteLeaseCurrent(locationLease)
      ? normalizeLocation(checkpoint(rows.get(locationId), locationId)?.location)
      : undefined,
  };
};

type CheckpointLease = ReturnType<typeof captureAllThreadsWriteLease>;
type FactReader = Pick<CheckpointLease, 'sessionId' | 'roomId' | 'fence'>;
const readFacts = (
  store: IDBObjectStore,
  reader: FactReader,
  raw: unknown,
  accept: (facts: AllThreadsFact[]) => void
) => {
  const { sessionId, roomId, fence } = reader;
  const facts = normalizeFacts(raw, isEncryptedRoom(sessionId, roomId));
  loadKnownRedactedRelationEventIds(
    store,
    roomId,
    new Set(facts.flatMap(factEventIds)),
    fence.removed,
    (ids) => accept(scrubFacts(facts, ids)),
    () => {}
  );
};

type Checkpoint = NonNullable<CachedMetaRecord['allThreads']>;
type WriteLease = CacheStoreWriteLease & { fence?: CheckpointLease['fence']; version?: number };
const write = async (
  lease: WriteLease,
  value: AllThreadsLocation | readonly AllThreadsFact[],
  check = () => true
) => {
  if (!lease.roomId) return false;
  const { sessionId, roomId, fence } = lease;
  const current = () =>
    isCacheWritable() &&
    isCacheStoreWriteLeaseCurrent(lease) &&
    !fence?.discarded &&
    lease.version === fence?.version &&
    check();
  if (!current()) return false;
  const metaKey = buildMetaKey(roomId, SCOPE);
  let saved = false;
  const writeRow = (_row: unknown, store: IDBObjectStore) => {
    if (!current()) return;
    const put = (allThreads: Checkpoint) => {
      if (!current()) return;
      const row = { roomId, scope: SCOPE, metaKey, updatedAt: Date.now(), allThreads };
      if (allThreads.facts?.length === 0) store.delete(metaKey);
      // Facts are eviction candidates even without events or attachments. The zero stamp
      // lists them in the room-open index without making the room look recently opened.
      else
        store.put({
          ...row,
          lastOpenedTs: allThreads.facts ? 0 : undefined,
        } satisfies CachedMetaRecord);
      saved = true;
    };
    if ('scrollTop' in value) {
      const location = normalizeLocation(value);
      if (location) put({ v: 2, location });
    } else if (fence) {
      readFacts(store, { sessionId, roomId, fence }, value, (facts) => {
        if (isEncryptedRoom(sessionId, roomId)) facts = facts.map(pointerOnly);
        put({ v: 2, facts });
      });
    }
  };
  try {
    await updateMetaRecord(sessionId, roomId, SCOPE, writeRow, lease);
  } catch (error) {
    if (isCacheStoreWriteLeaseCurrent(lease)) reportCacheWriteError('allThreadsCheckpoint', error);
    return false;
  }
  return saved;
};

export const saveAllThreadsFacts = (
  lease: CheckpointLease,
  facts: readonly AllThreadsFact[],
  canWrite?: () => boolean
) => write(lease, facts, canWrite);
export const saveAllThreadsLocation = (lease: CacheStoreWriteLease, location: AllThreadsLocation) =>
  write(lease, location);

/** Scrub even after engine stop, without reopening the database or recreating a deleted row. */
export const scrubAllThreadsPlaintext = async (sessionId: string, roomId: string) => {
  try {
    const db = await openCacheStore(sessionId);
    if (!db) return;
    const txn = db.transaction(META_STORE, 'readwrite');
    const request = txn.objectStore(META_STORE).openCursor(buildMetaKey(roomId, SCOPE));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const row = cursor.value as CachedMetaRecord;
      if (!hasPlaintextFacts(row.allThreads?.facts)) return;
      cursor.update({
        ...row,
        allThreads: { v: 2, facts: normalizeFacts(row.allThreads?.facts, true).map(pointerOnly) },
      });
    };
    await transactionComplete(txn);
  } catch (error) {
    reportCacheWriteError('allThreadsCheckpoint.scrub', error);
  }
};
