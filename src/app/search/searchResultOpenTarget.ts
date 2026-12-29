import {
  IEvent,
  IEventWithRoomId,
  MatrixClient,
  MatrixEvent,
  RelationType,
  Room,
} from 'matrix-js-sdk';
import { isAllThreadsEventRemoved } from '../event-store/cache/eventRepository';
import { getBundledThreadPreviews } from '../event-store/threads/threadBundledPreviews';
import { resolveThreadRevision, threadEditRevision } from '../event-store/threads/threadRevision';
import { resolveThreadSummaryInfo } from '../event-store/threads/threadPresentation';
import { getThreadSummaryStateSnapshot } from '../event-store/threads/threadSummaryState';
import { isRecord } from '../lib/isRecord';
import {
  collectEmbeddedRelationEventIds,
  compareReplacementRevision,
  getReplacementRevision,
  isKnownRedactedEventId,
  stripRedactedRelationsFromRawEvent,
  withoutRawReplacement,
  type ReplacementRevision,
} from '../matrix/eventRevision';
import {
  getThreadSummaryEventInfo,
  isThreadSummaryContent,
  pickLatestThreadSummaryInfo,
  type ThreadSummaryInfo,
} from '../matrix/protocol/threadSummary';
import { getSearchResultRevision } from './searchResultPreview';

const LEGACY_THREAD_REL = 'org.matrix.msc3440.thread';

export type SearchResultOpenTarget = {
  mainEventId: string;
  threadRootId?: string;
  /** A thread's title notice: it opens its thread, which it stands for, not the notice. */
  threadTitle?: true;
};

export type SearchHitThread = {
  threadRootId: string;
  threadTitle?: true;
  titleSender?: string;
};
/** A raw observation, or a confirmed removal. Unavailable is not a removal. */
export type SearchHitOriginal = Partial<IEvent> | false;
type MaybeRoom = Room | null | undefined;

export const getSearchResultOpenTarget = (
  event: Pick<IEventWithRoomId, 'content' | 'event_id'>
): SearchResultOpenTarget => {
  const relation = event.content['m.relates_to'];
  const threadRootId =
    relation?.rel_type === RelationType.Thread && relation.event_id ? relation.event_id : undefined;

  return {
    mainEventId:
      relation?.rel_type === RelationType.Replace && relation.event_id
        ? relation.event_id
        : event.event_id,
    threadRootId,
    ...(threadRootId && isThreadSummaryContent(event.content) ? { threadTitle: true } : {}),
  };
};

const hasBundledThread = (unsigned: unknown): boolean => {
  const rels = isRecord(unsigned) ? unsigned['m.relations'] : undefined;
  return isRecord(rels) && Boolean(rels[RelationType.Thread] ?? rels[LEGACY_THREAD_REL]);
};

const getBundledTitle = (
  room: MaybeRoom,
  root: MatrixEvent | null | undefined,
  removed?: (id: string) => boolean
) => {
  if (typeof room?.getThread !== 'function' || typeof root?.getId !== 'function') return undefined;
  const ids = new Set(
    root instanceof MatrixEvent
      ? [...collectEmbeddedRelationEventIds([root.event])].filter((id) => removed?.(id))
      : []
  );
  const visible = ids.size
    ? new MatrixEvent(stripRedactedRelationsFromRawEvent(root.event, ids))
    : root;
  const title = getBundledThreadPreviews(room, visible).title;
  return title ? getThreadSummaryEventInfo(title) : undefined;
};

const threadRelId = (rel: unknown) =>
  isRecord(rel) &&
  (rel.rel_type === RelationType.Thread || rel.rel_type === LEGACY_THREAD_REL) &&
  typeof rel.event_id === 'string'
    ? rel.event_id
    : undefined;

const toThread = (
  id: string,
  content: unknown,
  unsigned: unknown,
  root: boolean,
  rel?: string,
  sender?: string
): SearchHitThread | null => {
  const rec = isRecord(content) ? content : undefined;
  const rootId = threadRelId(rec?.['m.relates_to']) ?? rel;
  if (!rootId || rootId === id)
    return root || hasBundledThread(unsigned) ? { threadRootId: id } : null;
  return rec && isThreadSummaryContent(rec)
    ? { threadRootId: rootId, threadTitle: true, titleSender: sender }
    : { threadRootId: rootId };
};

const inspectLoaded = (room: MaybeRoom, id: string, knownRoot = false) => {
  const ev = room?.findEventById?.(id);
  if (!ev) return undefined;
  const rel = threadRelId(ev.getRelation?.()) ?? ev.threadRootId;
  const root = Boolean(ev.isThreadRoot || knownRoot || room?.getThread?.(id));
  return toThread(
    id,
    ev.getWireContent?.() ?? ev.getContent?.(),
    ev.getUnsigned?.(),
    root,
    rel,
    ev.getSender?.()
  );
};

export const resolveSearchOriginalThread = (
  room: MaybeRoom,
  id: string,
  original?: Partial<IEvent>,
  knownRoot = Boolean(room?.getThread?.(id))
) => {
  const loaded = inspectLoaded(room, id, knownRoot);
  return (
    loaded ||
    (original
      ? toThread(id, original.content, original.unsigned, knownRoot, undefined, original.sender)
      : loaded)
  );
};

export const resolveSyncSearchHitThread = (
  event: IEventWithRoomId,
  target: SearchResultOpenTarget,
  room: MaybeRoom,
  isKnownRoot = false,
  original?: SearchHitOriginal
): Partial<SearchHitThread> & { needsFetch?: true } => {
  const { mainEventId: id, threadRootId, threadTitle } = target;
  if (threadRootId) return { threadRootId, threadTitle };
  const knownRoot = isKnownRoot || Boolean(room?.getThread?.(id));
  if (id === event.event_id)
    return knownRoot || hasBundledThread(event.unsigned)
      ? { threadRootId: id }
      : original && original !== event
        ? (resolveSearchOriginalThread(room, id, original) ?? {})
        : {};
  const placement = resolveSearchOriginalThread(room, id, original || undefined, knownRoot);
  return (
    placement ?? (knownRoot ? { threadRootId: id } : placement === null ? {} : { needsFetch: true })
  );
};

export const loadSearchHitOriginal = async (
  client: MatrixClient,
  roomId: string,
  id: string,
  sessionId?: string
): Promise<SearchHitOriginal | undefined> => {
  const room = client.getRoom(roomId);
  if (isSearchEventRemoved(room, sessionId, roomId, id)) return false;
  const loaded = room?.findEventById?.(id);
  if (loaded) return loaded.event;
  const raw = await client.fetchRoomEvent(roomId, id);
  if (raw?.unsigned?.redacted_because) return false;
  if (!raw || (raw.event_id && raw.event_id !== id)) return undefined;
  return raw;
};

const isSearchEventRemoved = (
  room: MaybeRoom,
  sessionId: string | undefined,
  roomId: string,
  id?: string
) =>
  !!id &&
  ((!!room && isKnownRedactedEventId(room, id)) ||
    (!!sessionId && isAllThreadsEventRemoved(sessionId, roomId, id)));

export const searchThreadKey = (roomId: string, id: string) => `${roomId}\u0000${id}`;

export const withSearchOriginal = (
  originals: ReadonlyMap<string, SearchHitOriginal>,
  roomId: string,
  id: string,
  original?: SearchHitOriginal
) => {
  const key = searchThreadKey(roomId, id);
  return original === undefined || originals.get(key) === false
    ? originals
    : new Map(originals).set(key, original);
};

/** Index original observations before ranking can discard their hits. */
export const searchOriginals = (
  items: Iterable<{ event: IEventWithRoomId }>,
  cached?: ReadonlyMap<string, SearchHitOriginal>
) => {
  const originals = new Map<string, SearchHitOriginal>(cached);
  for (const { event } of items) {
    if (event.content?.['m.relates_to']?.rel_type === RelationType.Replace) continue;
    const key = searchThreadKey(event.room_id, event.event_id);
    if (event.unsigned?.redacted_because) originals.set(key, false);
    else if (!originals.has(key)) originals.set(key, event);
  }
  return (roomId: string, id: string) => originals.get(searchThreadKey(roomId, id));
};

export const searchEditOriginalRefs = (
  items: Iterable<{ event: IEventWithRoomId }>,
  needsRead: (event: IEventWithRoomId, id: string) => boolean = () => true
) => {
  const refs = new Map<string, [string, string]>();
  for (const { event } of items) {
    const id = getSearchResultOpenTarget(event).mainEventId;
    if (id !== event.event_id && needsRead(event, id))
      refs.set(searchThreadKey(event.room_id, id), [event.room_id, id]);
  }
  return [...refs.values()];
};

const readSearchRevision = (event: IEventWithRoomId, removed: (id?: string) => boolean) => {
  const { content, edit } = getSearchResultRevision(event);
  if (!edit?.unsigned?.redacted_because && !removed(edit?.event_id))
    return { event, content, edit, stripped: false };
  const original = { ...event, unsigned: withoutRawReplacement(event).unsigned };
  return { ...getSearchResultRevision(original), event: original, stripped: true };
};

const summaryRevision = (info?: ThreadSummaryInfo) =>
  info?.replacingEventId && info.eventTs !== undefined
    ? { eventId: info.replacingEventId, ts: info.eventTs }
    : undefined;

const searchNoticeInfo = (
  id: string,
  ts: number,
  content: IEventWithRoomId['content'],
  revision?: ReplacementRevision
): ThreadSummaryInfo | undefined =>
  isThreadSummaryContent(content)
    ? getThreadSummaryEventInfo({
        getContent: () => content,
        getId: () => id,
        getTs: () => revision?.ts ?? ts,
        replacingEvent: () => (revision ? { getId: () => revision.eventId } : null),
      })
    : revision && { eventId: id, eventTs: revision.ts, replacingEventId: revision.eventId };

/** One projection for the ranked hit and for rechecking it after Open. */
export const projectSearchHit = (
  raw: IEventWithRoomId,
  room: MaybeRoom,
  sessionId: string | undefined,
  { threadRootId, threadTitle, titleSender }: Partial<SearchHitThread>,
  original?: SearchHitOriginal
) => {
  const openTarget = getSearchResultOpenTarget(raw);
  const id = openTarget.mainEventId;
  const standalone = id !== raw.event_id;
  const removed = (id?: string) => isSearchEventRemoved(room, sessionId, raw.room_id, id);
  const { event, content, edit, stripped } = readSearchRevision(raw, removed);
  const revision = standalone
    ? threadTitle && room && titleSender
      ? threadEditRevision(room, id, titleSender, new MatrixEvent(raw))
      : undefined
    : getReplacementRevision(raw.sender, edit);
  if (
    original === false ||
    raw.unsigned?.redacted_because ||
    removed(raw.event_id) ||
    removed(id) ||
    (threadTitle && (removed(threadRootId) || (standalone && !revision)))
  )
    return undefined;
  const summary = threadTitle
    ? searchNoticeInfo(id, raw.origin_server_ts, content, revision)
    : threadRootId === event.event_id && hasBundledThread(event.unsigned)
      ? getBundledTitle(room, new MatrixEvent(event), removed)
      : undefined;
  const target: SearchResultOpenTarget = {
    mainEventId: id,
    threadRootId,
    ...(threadTitle && isThreadSummaryContent(content) && { threadTitle: true }),
  };
  const authorize = (shown?: ThreadSummaryInfo) =>
    ![
      shown?.eventId,
      shown?.replacingEventId,
      raw.event_id,
      id,
      edit?.event_id,
      target.threadTitle ? threadRootId : undefined,
    ].some(removed);
  return {
    event,
    target,
    content,
    summary,
    authorize,
    original,
    stripped,
    titleNotice: threadTitle,
  };
};

type PlacedSearchHit = NonNullable<ReturnType<typeof projectSearchHit>>;

const originalNoticeInfo = (
  roomId: string,
  original: Partial<IEvent>,
  removed: (id?: string) => boolean
) => {
  const { event_id, sender, origin_server_ts, type, content } = original;
  if (
    !event_id ||
    !sender ||
    typeof origin_server_ts !== 'number' ||
    !type ||
    !content ||
    !isThreadSummaryContent(content)
  )
    return undefined;
  const raw = { ...original, room_id: roomId, event_id, sender, origin_server_ts, type, content };
  const shown = readSearchRevision(raw, removed);
  return searchNoticeInfo(
    event_id,
    origin_server_ts,
    shown.content,
    getReplacementRevision(sender, shown.edit)
  );
};

/** An edit replaces its own notice; independent notices compete in the shared title picker. */
export const searchThreadTitles = (
  hits: Iterable<PlacedSearchHit>,
  sessionId: string | undefined,
  getRoom: (roomId: string) => MaybeRoom,
  localTitle: (roomId: string, rootId: string) => ThreadSummaryInfo | undefined
) => {
  const evidence = new Map<string, (ThreadSummaryInfo | undefined)[]>();
  for (const { event, target, summary, original, titleNotice } of hits) {
    const root = target.threadRootId;
    if (!root) continue;
    const key = searchThreadKey(event.room_id, root);
    const batch = evidence.get(key) ?? [];
    const room = getRoom(event.room_id);
    const id = target.mainEventId;
    const removed = (removedId?: string) =>
      isSearchEventRemoved(room, sessionId, event.room_id, removedId);
    batch.push(summary);
    if (
      id !== event.event_id &&
      original &&
      threadRelId(original.content?.['m.relates_to']) === root
    )
      batch.push(originalNoticeInfo(event.room_id, original, removed));
    if (titleNotice && room) {
      const live = room.findEventById?.(id);
      if (live instanceof MatrixEvent && isThreadSummaryContent(live.getOriginalContent())) {
        const resolved = resolveThreadRevision(room, id, [live]);
        const edit = resolved?.source.edit;
        if (resolved?.content && !removed(edit?.eventId))
          batch.push(searchNoticeInfo(id, live.getTs(), resolved.content, edit));
        else if (edit && removed(edit.eventId))
          batch.push(searchNoticeInfo(id, live.getTs(), live.getOriginalContent()));
      }
    } else if (
      original &&
      id === root &&
      root !== event.event_id &&
      hasBundledThread(original.unsigned)
    )
      batch.push(
        getBundledTitle(room, new MatrixEvent({ ...original, room_id: event.room_id }), removed)
      );
    evidence.set(key, batch);
  }
  const selected = new Map<
    string,
    {
      info?: ThreadSummaryInfo;
      byNotice: Map<string | ThreadSummaryInfo, ThreadSummaryInfo>;
    }
  >();
  const choose = (roomId: string, rootId: string, key: string) => {
    const room = getRoom(roomId);
    const removed = (id?: string) => isSearchEventRemoved(room, sessionId, roomId, id);
    if (removed(rootId)) return undefined;
    const thread = room?.getThread?.(rootId);
    const root = thread?.rootEvent ?? room?.findEventById?.(rootId);
    const byNotice = new Map<string | ThreadSummaryInfo, ThreadSummaryInfo>();
    for (const info of [
      ...(evidence.get(key) ?? []),
      localTitle(roomId, rootId),
      getThreadSummaryStateSnapshot(sessionId, roomId).get(rootId),
      resolveThreadSummaryInfo({ thread }),
      getBundledTitle(room, root, removed),
    ]) {
      if (!info || removed(info.eventId) || removed(info.replacingEventId)) continue;
      const notice = info.eventId ?? info;
      const prior = byNotice.get(notice);
      const order = compareReplacementRevision(summaryRevision(info), summaryRevision(prior));
      if (order > 0 || !prior) byNotice.set(notice, info);
      else if (!order && prior.summaryText && info.summaryText)
        byNotice.set(notice, pickLatestThreadSummaryInfo(prior, info) ?? prior);
    }
    const chosen = { info: pickLatestThreadSummaryInfo(...byNotice.values()), byNotice };
    selected.set(key, chosen);
    return chosen;
  };
  return (roomId: string, rootId: string, noticeId?: string) => {
    const key = searchThreadKey(roomId, rootId);
    const chosen = selected.get(key) ?? choose(roomId, rootId, key);
    return noticeId ? chosen?.byNotice.get(noticeId) : chosen?.info;
  };
};
