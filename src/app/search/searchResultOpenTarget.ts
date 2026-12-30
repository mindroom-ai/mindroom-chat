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

const getBundledTitleNotices = (
  room: MaybeRoom,
  root: MatrixEvent | null | undefined,
  removed?: (id: string) => boolean
) => {
  if (typeof room?.getThread !== 'function' || typeof root?.getId !== 'function') return [];
  const ids = new Set(
    root instanceof MatrixEvent
      ? [...collectEmbeddedRelationEventIds([root.event])].filter((id) => removed?.(id))
      : []
  );
  const visible = ids.size
    ? new MatrixEvent(stripRedactedRelationsFromRawEvent(root.event, ids))
    : root;
  const notices: MatrixEvent[] = [];
  getBundledThreadPreviews(room, visible, undefined, (event) => notices.push(event));
  return notices;
};

const threadRelId = (rel: unknown) =>
  isRecord(rel) &&
  (rel.rel_type === RelationType.Thread || rel.rel_type === LEGACY_THREAD_REL) &&
  typeof rel.event_id === 'string'
    ? rel.event_id
    : undefined;

export const resolveSearchOriginalThread = (
  room: MaybeRoom,
  id: string,
  original?: Partial<IEvent>,
  knownRoot = Boolean(room?.getThread?.(id))
): SearchHitThread | null | undefined => {
  const loaded = room?.findEventById?.(id);
  if (!loaded && !original) return undefined;
  const content = loaded?.getWireContent?.() ?? loaded?.getContent?.() ?? original?.content;
  const root =
    threadRelId(content?.['m.relates_to']) ??
    threadRelId(loaded?.getRelation?.()) ??
    loaded?.threadRootId;
  if (root && root !== id)
    return content && isThreadSummaryContent(content)
      ? {
          threadRootId: root,
          threadTitle: true,
          titleSender: loaded?.getSender?.() ?? original?.sender,
        }
      : { threadRootId: root };
  return knownRoot ||
    loaded?.isThreadRoot ||
    hasBundledThread(loaded?.getUnsigned?.() ?? original?.unsigned)
    ? { threadRootId: id }
    : null;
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

export const canUseSearchTitle = (
  room: MaybeRoom,
  sessionId: string | undefined,
  roomId: string,
  rootId: string,
  info?: ThreadSummaryInfo
) =>
  ![rootId, info?.eventId, info?.replacingEventId].some((id) =>
    isSearchEventRemoved(room, sessionId, roomId, id)
  );

export const searchThreadKey = (roomId: string, id: string) => `${roomId}\u0000${id}`;

export type SearchOriginals = Readonly<Record<string, SearchHitOriginal | undefined>>;

export const withSearchOriginal = (
  originals: SearchOriginals,
  roomId: string,
  id: string,
  original?: SearchHitOriginal
) => {
  const key = searchThreadKey(roomId, id);
  return original === undefined || originals[key] === false
    ? originals
    : { ...originals, [key]: original };
};

const add = <T>(groups: Map<string, T[]>, key: string, item: T) => {
  const group = groups.get(key);
  if (group) group.push(item);
  else groups.set(key, [item]);
};

/** Keep the originals, redactions and edits that ranking might discard. */
export const searchSources = (
  items: readonly { event: IEventWithRoomId }[],
  cached?: SearchOriginals
) => {
  const groups = new Map<string, IEventWithRoomId[]>();
  for (const { event } of items)
    add(
      groups,
      searchThreadKey(event.room_id, getSearchResultOpenTarget(event).mainEventId),
      event
    );
  const events = (roomId: string, id: string) => groups.get(searchThreadKey(roomId, id)) ?? [];
  const original = (roomId: string, id: string) => {
    const originals = events(roomId, id).filter((event) => event.event_id === id);
    return originals.some(({ unsigned }) => unsigned?.redacted_because)
      ? (false as const)
      : (cached?.[searchThreadKey(roomId, id)] ?? originals[0]);
  };
  return { events, original };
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

const readSearchRevision = <
  T extends Pick<IEventWithRoomId, 'content' | 'sender' | 'room_id' | 'unsigned'>,
>(
  event: T,
  removed: (id?: string) => boolean
) => {
  const view = getSearchResultRevision(event);
  if (!view.edit?.unsigned?.redacted_because && !removed(view.edit?.event_id))
    return { ...view, event, stripped: false };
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

type NoticeRevision = {
  content: IEventWithRoomId['content'];
  revision?: ReplacementRevision;
  ts: number;
};

/** Select the same effective notice for every ranked observation of its original ID. */
export const searchNoticeRevisions = (
  sources: ReturnType<typeof searchSources>,
  sessionId?: string
) => {
  const byRoot = new Map<string, ReadonlySet<MatrixEvent>>();
  const bundledNotices = (roomId: string, rootId: string, room: MaybeRoom) => {
    const key = searchThreadKey(roomId, rootId);
    const existing = byRoot.get(key);
    if (existing) return existing;
    const notices = new Set<MatrixEvent>();
    byRoot.set(key, notices);
    const original = sources.original(roomId, rootId);
    if (!room || original === false || !canUseSearchTitle(room, sessionId, roomId, rootId))
      return notices;
    const read = (root: MatrixEvent | undefined) => {
      if (root?.isRedacted?.()) return;
      const removed = (id: string) => isSearchEventRemoved(room, sessionId, roomId, id);
      for (const notice of getBundledTitleNotices(room, root, removed)) {
        const id = notice.getId();
        if (!id) continue;
        const known = sources.original(roomId, id);
        const sender = room.findEventById?.(id)?.getSender?.() ?? (known || undefined)?.sender;
        if (known !== false && (!sender || sender === notice.getSender())) notices.add(notice);
      }
    };
    const loaded = room.getThread?.(rootId)?.rootEvent ?? room.findEventById?.(rootId);
    read(loaded);
    for (const raw of new Set([...sources.events(roomId, rootId), original])) {
      if (
        raw &&
        raw !== loaded?.event &&
        (!raw.event_id || raw.event_id === rootId) &&
        (!raw.room_id || raw.room_id === roomId) &&
        hasBundledThread(raw.unsigned)
      )
        read(new MatrixEvent({ ...raw, event_id: rootId, room_id: roomId }));
    }
    return notices;
  };
  const resolved = new Map<string, NoticeRevision | undefined>();
  const noticeFor = (
    roomId: string,
    rootId: string,
    id: string,
    room: MaybeRoom,
    sender: string
  ) => {
    const key = `${searchThreadKey(roomId, rootId)}\u0000${id}\u0000${sender}`;
    if (resolved.has(key)) return resolved.get(key);
    const removed = (eventId?: string) => isSearchEventRemoved(room, sessionId, roomId, eventId);
    const live = room?.findEventById?.(id);
    const copies: MatrixEvent[] = [];
    const belongsToRoot = (content: IEventWithRoomId['content']) => {
      const root = threadRelId(content['m.relates_to']);
      return !root || root === rootId;
    };
    if (
      live instanceof MatrixEvent &&
      live.getSender() === sender &&
      isThreadSummaryContent(live.getOriginalContent()) &&
      belongsToRoot(live.getOriginalContent())
    )
      copies.push(live);
    const edits = new Set<MatrixEvent>();
    let best: NoticeRevision | undefined;
    for (const raw of new Set([...sources.events(roomId, id), sources.original(roomId, id)])) {
      if (
        !raw ||
        raw.sender !== sender ||
        (raw.room_id && raw.room_id !== roomId) ||
        !raw.content ||
        removed(raw.event_id) ||
        raw.unsigned?.redacted_because
      )
        continue;
      if (raw.event_id !== id) {
        edits.add(new MatrixEvent(raw));
        continue;
      }
      if (!isThreadSummaryContent(raw.content) || !belongsToRoot(raw.content)) continue;
      const type = raw.type ?? 'm.room.message';
      const view = readSearchRevision(
        { ...raw, type, room_id: roomId, sender, content: raw.content },
        removed
      );
      if (room) copies.push(new MatrixEvent(view.event));
      // A search bundle can omit event type or relation metadata. Keep its wire fallback,
      // but do not use it to bypass validation of a complete replacement.
      const edit = view.edit;
      const relation = edit?.content?.['m.relates_to'];
      const wire =
        edit &&
        (!room || !edit.type || !relation) &&
        (!edit.room_id || edit.room_id === roomId) &&
        (!edit.type || edit.type === type) &&
        (!relation || (relation.rel_type === RelationType.Replace && relation.event_id === id));
      const revision = wire ? getReplacementRevision(sender, edit) : undefined;
      if (!best || compareReplacementRevision(revision, best.revision) > 0)
        best = {
          content: !edit || wire ? view.content : raw.content,
          ts: raw.origin_server_ts ?? 0,
          revision,
        };
    }
    for (const copy of bundledNotices(roomId, rootId, room))
      if (copy.getId() === id && copy.getSender() === sender) copies.push(copy);
    const view =
      room &&
      resolveThreadRevision(room, id, copies, undefined, undefined, {
        edits: new Map([[id, edits]]),
        isRemoved: (eventId) => !!sessionId && isAllThreadsEventRemoved(sessionId, roomId, eventId),
      });
    if (
      view?.content &&
      (!best || compareReplacementRevision(view.source.edit, best.revision) >= 0)
    )
      best = { content: view.content, ts: view.event?.getTs() ?? 0, revision: view.source.edit };
    resolved.set(key, best);
    return best;
  };
  const bundledRevisions = (roomId: string, rootId: string, room: MaybeRoom) =>
    Array.from(bundledNotices(roomId, rootId, room)).flatMap((event) => {
      const id = event.getId();
      const sender = event.getSender();
      const notice = id && sender && noticeFor(roomId, rootId, id, room, sender);
      const info = id && notice && searchNoticeInfo(id, notice.ts, notice.content, notice.revision);
      return info ? [info] : [];
    });
  return { noticeFor, bundledRevisions };
};

/** Keep ordinary hit content on its existing path, and apply the effective notice before matching. */
export const projectSearchHit = (
  raw: IEventWithRoomId,
  room: MaybeRoom,
  sessionId: string | undefined,
  { threadRootId, threadTitle: wasTitle, titleSender }: Partial<SearchHitThread>,
  original: SearchHitOriginal | undefined,
  noticeFor: ReturnType<typeof searchNoticeRevisions>['noticeFor']
) => {
  const { mainEventId: id } = getSearchResultOpenTarget(raw);
  const standalone = id !== raw.event_id;
  const removed = (eventId?: string) => isSearchEventRemoved(room, sessionId, raw.room_id, eventId);
  if (
    original === false ||
    raw.unsigned?.redacted_because ||
    removed(raw.event_id) ||
    removed(id) ||
    (wasTitle &&
      (removed(threadRootId) ||
        (standalone &&
          (!room ||
            !titleSender ||
            !threadEditRevision(room, id, titleSender, new MatrixEvent(raw))))))
  )
    return undefined;
  const view = readSearchRevision(raw, removed);
  const notice =
    wasTitle &&
    threadRootId &&
    noticeFor(raw.room_id, threadRootId, id, room, titleSender ?? raw.sender);
  const content = notice ? notice.content : view.content;
  const hitEditId = standalone ? raw.event_id : view.edit?.event_id;
  const revised = !!(notice && notice.revision && notice.revision.eventId !== hitEditId);
  const threadTitle = wasTitle && isThreadSummaryContent(content);
  const summary = notice && searchNoticeInfo(id, notice.ts, content, notice.revision);
  const target: SearchResultOpenTarget = {
    mainEventId: id,
    threadRootId,
    ...(threadTitle && { threadTitle: true }),
  };
  const authorize = (shown?: ThreadSummaryInfo) =>
    ![
      shown?.eventId,
      shown?.replacingEventId,
      raw.event_id,
      id,
      hitEditId,
      notice ? notice.revision?.eventId : undefined,
      threadTitle ? threadRootId : undefined,
    ].some(removed);
  return {
    ...view,
    target,
    content,
    summary,
    authorize,
    original,
    revised,
    hitEditId,
    effective: notice && notice.revision ? content : undefined,
  };
};

export type PlacedSearchHit = NonNullable<ReturnType<typeof projectSearchHit>>;

/** Resolve each notice (including an edit that cleared its title) before comparing titles. */
export const pickSearchThreadTitle = (infos: Iterable<ThreadSummaryInfo>) => {
  const byNotice = new Map<string | ThreadSummaryInfo, ThreadSummaryInfo>();
  for (const info of infos) {
    const revision = summaryRevision(info);
    if (!info.summaryText && !revision) continue;
    const key = info.eventId ?? info;
    const prior = byNotice.get(key);
    const order = compareReplacementRevision(revision, summaryRevision(prior));
    if (!prior || order > 0 || (!order && !info.summaryText)) byNotice.set(key, info);
    else if (!order && prior.summaryText)
      byNotice.set(key, pickLatestThreadSummaryInfo(prior, info) ?? prior);
  }
  return pickLatestThreadSummaryInfo(...byNotice.values());
};

export const searchThreadTitles = (
  hits: Iterable<PlacedSearchHit>,
  sessionId: string | undefined,
  getRoom: (roomId: string) => MaybeRoom,
  localTitle: (roomId: string, rootId: string) => ThreadSummaryInfo | undefined,
  bundledRevisions: ReturnType<typeof searchNoticeRevisions>['bundledRevisions']
) => {
  const evidence = new Map<string, ThreadSummaryInfo[]>();
  for (const { event, target, summary } of hits)
    if (target.threadRootId && summary)
      add(evidence, searchThreadKey(event.room_id, target.threadRootId), summary);
  const selected = new Map<string, { title?: ThreadSummaryInfo; revisions: ThreadSummaryInfo[] }>();
  return (roomId: string, rootId: string) => {
    const key = searchThreadKey(roomId, rootId);
    if (selected.has(key)) return selected.get(key);
    const room = getRoom(roomId);
    if (!canUseSearchTitle(room, sessionId, roomId, rootId)) return undefined;
    const thread = room?.getThread?.(rootId);
    const revisions = [
      ...(evidence.get(key) ?? []),
      localTitle(roomId, rootId),
      getThreadSummaryStateSnapshot(sessionId, roomId).get(rootId),
      resolveThreadSummaryInfo({ thread }),
      ...bundledRevisions(roomId, rootId, room),
    ].filter(
      (info): info is ThreadSummaryInfo =>
        !!info && canUseSearchTitle(room, sessionId, roomId, rootId, info)
    );
    const result = { title: pickSearchThreadTitle(revisions), revisions };
    selected.set(key, result);
    return result;
  };
};
