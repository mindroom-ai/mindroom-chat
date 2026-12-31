import type { ColumnViewport } from '../../../ui/scrollAnchorMemory';
import type { ReplacementRevision } from '../../../matrix/eventRevision';
import type { ThreadReplyBoundary } from '../../../matrix/client/threadReplyCounts';
import type { ThreadSummaryInfo } from '../../../matrix/protocol/threadSummary';
import { isRecord } from '../../../lib/isRecord';
import { buildMetaKey, type CachedMetaRecord } from './cacheStoreSchema';
import { loadBatchRedactions } from './cacheStoreRedactions';
import { adjustThreadBytes } from './cacheStoreLedger';
import { isEncryptedRoom } from './cacheStoreEncryption';

export const SCOPE = '__allThreads';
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
  /** Evidence on the root itself, not filter results. Re-evaluate agent trust on projection. */
  mentionsViewer: boolean;
  originalSenderIsViewer: boolean;
  /** A missing reply that proves involvement, or attribution from the named sender. */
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
  anchors: { roomId: string; rootId: string; offset: number; index?: number }[];
};

export const isEventId = (id: unknown): id is string =>
  typeof id === 'string' &&
  id.startsWith('$') &&
  id.length > 1 &&
  !id.includes('\0') &&
  !/[\ud800-\udfff]/u.test(id);
export const isRoomId = (id: unknown): id is string =>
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
        isManual: typeof value.isManual === 'boolean' ? value.isManual : undefined,
      }
    : undefined;

const datedEvent = (value: unknown) =>
  isRecord(value) && isEventId(value.eventId) && isNonnegative(value.ts)
    ? { eventId: value.eventId, ts: value.ts }
    : undefined;

// Allowlist the wire shape on BOTH sides of the boundary. This row must never acquire a whole
// ThreadRecord, a raw Matrix event, encrypted preview text, or thread-history coverage flags.
export const normalizeFact = (
  raw: unknown,
  pointersOnly: boolean,
  legacy = false
): AllThreadsFact | undefined => {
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
  if (pointersOnly || !isRecord(p)) return pointer;
  const mentionsViewer = legacy ? p.involved : p.mentionsViewer;
  const originalSenderIsViewer = legacy ? p.forUser : p.originalSenderIsViewer;
  if (
    !isNonnegative(pointer.replyCount) ||
    typeof pointer.unread !== 'boolean' ||
    typeof mentionsViewer !== 'boolean' ||
    typeof originalSenderIsViewer !== 'boolean'
  )
    return undefined;
  const caption = isRecord(p.caption) ? p.caption : undefined;
  const edit = datedEvent(caption?.edit);
  const source =
    caption && isEventId(caption.eventId) && (caption.edit === undefined || edit)
      ? { eventId: caption.eventId, edit }
      : undefined;
  return {
    ...pointer,
    presentation: {
      mentionsViewer,
      originalSenderIsViewer,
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

const COLUMN_IDS = ['working', 'needsYou', 'later', 'quiet', 'done'];
const normalizeColumns = (value: unknown): ColumnViewport | undefined => {
  if (!isRecord(value) || !isNumber(value.left) || !Array.isArray(value.panels)) return;
  const panels: ColumnViewport['panels'] = [];
  for (const panel of (value.panels as unknown[]).slice(0, COLUMN_IDS.length)) {
    if (!isRecord(panel)) continue;
    const { id, top, limit, row } = panel;
    if (typeof id === 'string' && COLUMN_IDS.includes(id) && isNonnegative(top)) {
      panels.push({
        id,
        top,
        limit: isNonnegative(limit) && Number.isInteger(limit) ? limit : undefined,
        row:
          isRecord(row) &&
          isNonnegative(row.index) &&
          row.index < THREAD_CATALOGUE_LIMIT &&
          Number.isInteger(row.index) &&
          isNumber(row.offset)
            ? { index: row.index, offset: row.offset }
            : undefined,
      });
    }
  }
  return { left: value.left, panels };
};

export const normalizeLocation = (raw: unknown): AllThreadsLocation | undefined => {
  if (!isRecord(raw) || !isNonnegative(raw.scrollTop) || !Array.isArray(raw.anchors)) return;
  const anchors: AllThreadsLocation['anchors'] = [];
  for (const anchor of (raw.anchors as unknown[]).slice(0, THREAD_CATALOGUE_LIMIT)) {
    if (!isRecord(anchor)) continue;
    const { roomId, rootId, offset, index } = anchor;
    if (isRoomId(roomId) && isEventId(rootId) && isNumber(offset))
      anchors.push({
        roomId,
        rootId,
        offset,
        ...(isNonnegative(index) && Number.isSafeInteger(index) && { index }),
      });
  }
  const columns = normalizeColumns(raw.columns);
  return { scrollTop: raw.scrollTop, anchors, ...(columns && { columns }) };
};

export const factEventIds = ({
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
    if (rootChanged) p.mentionsViewer = false;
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

const factScope = (id: string) => `${SCOPE}:${id}`;
export const factKey = (roomId: string, id: string) => buildMetaKey(roomId, factScope(id));

export type ActivityPath = [roomId: string, negativeActivity: number, rootId: string];
export const activityPath = (roomId: string, fact: AllThreadsFact): ActivityPath => [
  roomId,
  -fact.activity,
  fact.id,
];

/** One sparse multi-entry index. Numbers precede strings, so activity and owners have
 * disjoint key ranges. [roomId] alone lists plaintext to strip on encryption. */
export const replaceFact = (
  meta: IDBObjectStore,
  roomId: string,
  previous: CachedMetaRecord | undefined,
  fact?: AllThreadsFact
) => {
  const previousBytes = previous ? JSON.stringify(previous).length : 0;
  if (!fact) {
    if (previous) meta.delete(previous.metaKey);
    return -previousBytes;
  }
  const threadPaths: IDBValidKey[] = [
    activityPath(roomId, fact),
    ...factEventIds(fact).map((id) => [roomId, id]),
  ];
  if (fact.presentation) threadPaths.push([roomId]);
  const row: CachedMetaRecord = {
    roomId,
    scope: factScope(fact.id),
    metaKey: factKey(roomId, fact.id),
    updatedAt: Date.now(),
    fact,
    threadPaths,
  };
  meta.put(row);
  return JSON.stringify(row).length - previousBytes;
};

/** Skip directly to each legacy array and then past the room, including the new rows.
 * Location already has its own key. Never visit raw events or seed their ledger here. */
export const migrateThreadFacts = (meta: IDBObjectStore, sessionId: string) => {
  const request = meta.openKeyCursor(IDBKeyRange.bound('!', '"', false, true));
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    const key = cursor.key as string;
    const roomId = key.split('|', 1)[0]!;
    if (!isRoomId(roomId) || !key.includes('|')) return cursor.continue();
    const target = buildMetaKey(roomId, SCOPE);
    if (key < target) return cursor.continue(target);
    if (key === target) {
      const get = meta.get(target);
      get.onsuccess = () => {
        const row = get.result as CachedMetaRecord;
        const old = row.allThreads as { v: number; facts?: unknown } | undefined;
        if (
          row.roomId !== roomId ||
          row.scope !== SCOPE ||
          old?.v !== 2 ||
          !Array.isArray(old.facts)
        )
          return;
        meta.delete(target);
        const encrypted = isEncryptedRoom(sessionId, roomId);
        const facts = new Map<string, AllThreadsFact>();
        for (const raw of old.facts as unknown[]) {
          const fact = normalizeFact(raw, encrypted, true);
          if (fact) facts.set(fact.id, fact);
        }
        const ids = new Set([...facts.values()].flatMap(factEventIds));
        loadBatchRedactions(meta, roomId, ids, new Set(), (removed) => {
          let bytes = 0;
          for (const fact of facts.values())
            bytes += replaceFact(
              meta,
              roomId,
              undefined,
              scrubAllThreadsFact(fact, (id) => removed.has(id))
            );
          adjustThreadBytes(meta.transaction, roomId, bytes);
        });
      };
    }
    cursor.continue(`${roomId}}`);
  };
};
