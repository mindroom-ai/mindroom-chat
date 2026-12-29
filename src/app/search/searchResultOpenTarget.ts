import { IEventWithRoomId, MatrixClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { isAllThreadsEventRemoved } from '../event-store/cache/eventRepository';
import { getBundledThreadPreviews } from '../event-store/threads/threadBundledPreviews';
import { threadEditRevision } from '../event-store/threads/threadRevision';
import { resolveThreadSummaryInfo } from '../event-store/threads/threadPresentation';
import {
  getThreadSummaryStateSnapshot,
  storeThreadSummaryInState,
} from '../event-store/threads/threadSummaryState';
import { isRecord } from '../lib/isRecord';
import {
  compareReplacementRevision,
  getReplacementRevision,
  isKnownRedactedEventId,
  withoutRawReplacement,
  type ReplacementRevision,
} from '../matrix/eventRevision';
import {
  getNoticeTitle,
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
  notice?: ThreadSummaryInfo;
};
export type SearchHitAuthorization = (resolved?: SearchHitThread | null) => boolean;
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
  const title = getBundledThreadPreviews(room, root, undefined, removed).title;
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

export const resolveSyncSearchHitThread = (
  event: IEventWithRoomId,
  target: SearchResultOpenTarget,
  room: MaybeRoom,
  isKnownRoot = false,
  original?: IEventWithRoomId
): Partial<SearchHitThread> & { needsFetch?: true } => {
  const { mainEventId: id, threadRootId, threadTitle } = target;
  if (threadRootId) return { threadRootId, threadTitle };
  const knownRoot = isKnownRoot || Boolean(room?.getThread?.(id));
  if (id === event.event_id)
    return knownRoot || hasBundledThread(event.unsigned) ? { threadRootId: id } : {};
  const loaded = inspectLoaded(room, id, knownRoot);
  if (loaded) return loaded;
  if (original)
    return (
      toThread(id, original.content, original.unsigned, knownRoot, undefined, original.sender) ?? {}
    );
  return knownRoot ? { threadRootId: id } : loaded === null ? {} : { needsFetch: true };
};

export const fetchSearchHitThread = async (
  client: MatrixClient,
  roomId: string,
  id: string,
  sessionId?: string
): Promise<SearchHitThread | null | false> => {
  const room = client.getRoom(roomId);
  // An unavailable original permits hit-text fallback; a confirmed redaction does not.
  if (isSearchEventRemoved(room, sessionId, roomId, id)) return false;
  const loaded = inspectLoaded(room, id);
  if (loaded !== undefined) return loaded;
  const ev = await client.fetchRoomEvent(roomId, id);
  if (ev?.unsigned?.redacted_because) return false;
  const res = toThread(
    id,
    ev?.content,
    ev?.unsigned,
    Boolean(room?.getThread?.(id)),
    undefined,
    ev?.sender
  );
  if (
    res?.threadTitle &&
    ev?.event_id === id &&
    ev.sender &&
    ev.type &&
    ev.content &&
    typeof ev.origin_server_ts === 'number'
  ) {
    const original = {
      ...ev,
      event_id: id,
      room_id: roomId,
      sender: ev.sender,
      type: ev.type,
      content: ev.content,
      origin_server_ts: ev.origin_server_ts,
    };
    const { content, edit } = readSearchRevision(original, (eventId) =>
      isSearchEventRemoved(room, sessionId, roomId, eventId)
    );
    return {
      ...res,
      notice: searchNoticeInfo(original, id, content, getReplacementRevision(ev.sender, edit)),
    };
  }
  if (sessionId && res?.threadRootId === id && ev && hasBundledThread(ev.unsigned)) {
    const root = new MatrixEvent({ ...ev, event_id: ev.event_id ?? id, room_id: roomId });
    const info = getBundledTitle(room, root, (eventId) =>
      isSearchEventRemoved(room, sessionId, roomId, eventId)
    );
    if (info) storeThreadSummaryInState(sessionId, roomId, id, info);
  }
  return res;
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

/** Retain originals before collapsing editions of the same search hit. */
export const searchOriginals = (events: Iterable<IEventWithRoomId>) => {
  const originals = new Map<string, IEventWithRoomId>();
  for (const event of events) {
    if (event.content?.['m.relates_to']?.rel_type === RelationType.Replace) continue;
    const key = searchThreadKey(event.room_id, event.event_id);
    if (!originals.has(key) || event.unsigned?.redacted_because) originals.set(key, event);
  }
  return (roomId: string, id: string) => originals.get(searchThreadKey(roomId, id));
};

const readSearchRevision = (event: IEventWithRoomId, removed: (id?: string) => boolean) => {
  const { content, edit } = getSearchResultRevision(event);
  const editRemoved = () => !!edit?.unsigned?.redacted_because || removed(edit?.event_id);
  if (!edit || !editRemoved()) return { event, content, edit, editRemoved, stripped: false };
  const original = { ...event, unsigned: withoutRawReplacement(event).unsigned };
  return { ...getSearchResultRevision(original), event: original, editRemoved, stripped: true };
};

const summaryRevision = (info?: ThreadSummaryInfo) =>
  info?.replacingEventId && info.eventTs !== undefined
    ? { eventId: info.replacingEventId, ts: info.eventTs }
    : undefined;

const searchNoticeInfo = (
  event: IEventWithRoomId,
  id: string,
  content: IEventWithRoomId['content'],
  revision?: ReplacementRevision
) =>
  getThreadSummaryEventInfo({
    getContent: () => content,
    getId: () => id,
    getTs: () => revision?.ts ?? event.origin_server_ts,
    replacingEvent: () => (revision ? { getId: () => revision.eventId } : null),
  });

/** One projection for the visible hit and for the original lookup already done by Open. */
export const projectSearchHit = (
  raw: IEventWithRoomId,
  room: MaybeRoom,
  sessionId: string | undefined,
  placement: Partial<SearchHitThread>,
  original?: IEventWithRoomId
) => {
  const targetOf = getSearchResultOpenTarget(raw);
  const id = targetOf.mainEventId;
  const standalone = id !== raw.event_id;
  const removed = (id?: string) => isSearchEventRemoved(room, sessionId, raw.room_id, id);
  const { event, content, edit, editRemoved, stripped } = readSearchRevision(raw, removed);
  const project = ({
    threadRootId,
    threadTitle,
    titleSender,
    notice,
  }: Partial<SearchHitThread> = placement) => {
    const target = threadRootId
      ? { ...targetOf, threadRootId, ...(threadTitle && { threadTitle }) }
      : targetOf;
    const revision = standalone
      ? threadTitle && room && titleSender
        ? threadEditRevision(room, id, titleSender, new MatrixEvent(raw))
        : undefined
      : getReplacementRevision(raw.sender, edit);
    const authorize = (shown?: ThreadSummaryInfo) =>
      !raw.unsigned?.redacted_because &&
      !original?.unsigned?.redacted_because &&
      !removed(raw.event_id) &&
      !removed(id) &&
      (stripped || !editRemoved()) &&
      !(threadTitle && (removed(threadRootId) || (standalone && !revision))) &&
      !removed(shown?.eventId) &&
      !removed(shown?.replacingEventId);
    if (!authorize()) return undefined;
    const summary = threadTitle
      ? searchNoticeInfo(event, id, content, revision)
      : threadRootId === event.event_id && hasBundledThread(event.unsigned)
        ? getBundledTitle(room, new MatrixEvent(event), removed)
        : undefined;
    const loaded = standalone && threadTitle ? room?.findEventById?.(id) : undefined;
    const live =
      room && threadRootId && loaded instanceof MatrixEvent
        ? getNoticeTitle(room, threadRootId, loaded)
        : undefined;
    const order = compareReplacementRevision(summaryRevision(live), summaryRevision(notice));
    const currentNotice =
      order === 0 ? pickLatestThreadSummaryInfo(live, notice) : order > 0 ? live : notice;
    return {
      event,
      target,
      content,
      summary,
      authorize,
      original,
      notice: currentNotice,
      stripped,
    };
  };
  const hit = project(placement);
  return hit && { ...hit, withPlacement: project };
};

type PlacedSearchHit = NonNullable<ReturnType<typeof projectSearchHit>>;

export const searchThreadKey = (roomId: string, rootId: string) => `${roomId}\u0000${rootId}`;

/** An edit replaces its own notice; independent notices compete in the shared title picker. */
export const searchThreadTitles = (
  hits: Iterable<PlacedSearchHit>,
  sessionId: string | undefined,
  getRoom: (roomId: string) => MaybeRoom,
  localTitles: (roomId: string, rootId: string) => (ThreadSummaryInfo | undefined)[]
) => {
  const evidence = new Map<string, ThreadSummaryInfo[]>();
  for (const { event, target, summary, notice } of hits) {
    if (!target.threadRootId || !summary) continue;
    const key = searchThreadKey(event.room_id, target.threadRootId);
    const batch = evidence.get(key);
    const infos = notice ? [summary, notice] : [summary];
    if (batch) batch.push(...infos);
    else evidence.set(key, infos);
  }
  const selected = new Map<string, ThreadSummaryInfo | undefined>();
  return (roomId: string, rootId: string, extra?: (ThreadSummaryInfo | undefined)[]) => {
    const key = searchThreadKey(roomId, rootId);
    if (!extra && selected.has(key)) return selected.get(key);
    const room = getRoom(roomId);
    const removed = (id?: string) => isSearchEventRemoved(room, sessionId, roomId, id);
    if (removed(rootId)) return undefined;
    const thread = room?.getThread?.(rootId);
    const root = thread?.rootEvent ?? room?.findEventById?.(rootId);
    const byNotice = new Map<string | ThreadSummaryInfo, ThreadSummaryInfo>();
    for (const info of [
      ...(evidence.get(key) ?? []),
      ...(extra ?? []),
      ...localTitles(roomId, rootId),
      getThreadSummaryStateSnapshot(sessionId, roomId).get(rootId),
      resolveThreadSummaryInfo({ thread }),
      getBundledTitle(room, root, removed),
    ]) {
      if (!info?.summaryText || removed(info.eventId) || removed(info.replacingEventId)) continue;
      const notice = info.eventId ?? info;
      const prior = byNotice.get(notice);
      const order = compareReplacementRevision(summaryRevision(info), summaryRevision(prior));
      if (order >= 0)
        byNotice.set(notice, order ? info : (pickLatestThreadSummaryInfo(prior, info) ?? info));
    }
    const info = pickLatestThreadSummaryInfo(...byNotice.values());
    if (!extra) selected.set(key, info);
    return info;
  };
};
