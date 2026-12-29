import { IEventWithRoomId, MatrixClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { isAllThreadsEventRemoved } from '../event-store/cache/eventRepository';
import { getBundledThreadPreviews } from '../event-store/threads/threadBundledPreviews';
import { threadEditRevision } from '../event-store/threads/threadRevision';
import { resolveThreadSummaryInfo } from '../event-store/threads/threadPresentation';
import { storeThreadSummaryInState } from '../event-store/threads/threadSummaryState';
import { isRecord } from '../lib/isRecord';
import {
  compareReplacementRevision,
  getReplacementRevision,
  isKnownRedactedEventId,
  withoutRawReplacement,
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

export type SearchHitThread = { threadRootId: string; threadTitle?: true; titleSender?: string };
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
): Promise<SearchHitThread | null> => {
  const room = client.getRoom(roomId);
  const loaded = inspectLoaded(room, id);
  if (loaded !== undefined) return loaded;
  const ev = await client.fetchRoomEvent(roomId, id);
  const res = toThread(
    id,
    ev?.content,
    ev?.unsigned,
    Boolean(room?.getThread?.(id)),
    undefined,
    ev?.sender
  );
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

/** One detached observation, authorized against the same evidence at display and open time. */
export const projectSearchHit = (
  event: IEventWithRoomId,
  room: MaybeRoom,
  sessionId: string | undefined,
  placement: Partial<SearchHitThread>,
  original?: IEventWithRoomId
) => {
  const raw = getSearchResultOpenTarget(event);
  const { threadRootId, threadTitle } = placement;
  const target = threadRootId ? { ...raw, threadRootId, ...(threadTitle && { threadTitle }) } : raw;
  const id = target.mainEventId;
  const standalone = id !== event.event_id;
  const removed = (eventId?: string) =>
    isSearchEventRemoved(room, sessionId, event.room_id, eventId);
  const { content, edit } = getSearchResultRevision(event);
  const editRemoved = () => !!edit?.unsigned?.redacted_because || removed(edit?.event_id);
  const strip = !!(threadTitle && edit && editRemoved());
  const current = strip ? { ...event, unsigned: withoutRawReplacement(event).unsigned } : event;
  const titleEdit = (place: Partial<SearchHitThread>) =>
    room && place.titleSender
      ? threadEditRevision(room, id, place.titleSender, new MatrixEvent(event))
      : undefined;
  const revision = standalone
    ? threadTitle
      ? titleEdit(placement)
      : undefined
    : getReplacementRevision(event.sender, strip ? undefined : edit);
  const authorize = (resolved?: SearchHitThread | null, shown?: ThreadSummaryInfo) => {
    const place = resolved ?? placement;
    return (
      !event.unsigned?.redacted_because &&
      !original?.unsigned?.redacted_because &&
      !removed(event.event_id) &&
      !removed(id) &&
      (strip || !editRemoved()) &&
      !(
        place.threadTitle &&
        (removed(place.threadRootId) ||
          (standalone && !(resolved ? titleEdit(resolved) : revision)))
      ) &&
      !removed(shown?.eventId) &&
      !removed(shown?.replacingEventId)
    );
  };
  if (!authorize()) return undefined;
  const effective = strip ? getSearchResultRevision(current).content : content;
  const summary = threadTitle
    ? getThreadSummaryEventInfo({
        getContent: () => effective,
        getId: () => id,
        getTs: () => revision?.ts ?? event.origin_server_ts,
        replacingEvent: () => (revision ? { getId: () => revision.eventId } : null),
      })
    : threadRootId === event.event_id && hasBundledThread(current.unsigned)
      ? getBundledTitle(room, new MatrixEvent(current), removed)
      : undefined;
  return { event: current, target, content: effective, summary, authorize, original };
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
  for (const { event, target, summary } of hits) {
    if (!target.threadRootId || !summary) continue;
    const key = searchThreadKey(event.room_id, target.threadRootId);
    const batch = evidence.get(key);
    if (batch) batch.push(summary);
    else evidence.set(key, [summary]);
  }
  const selected = new Map<string, ThreadSummaryInfo | undefined>();
  return (roomId: string, rootId: string) => {
    const key = searchThreadKey(roomId, rootId);
    if (selected.has(key)) return selected.get(key);
    const room = getRoom(roomId);
    const removed = (id?: string) => isSearchEventRemoved(room, sessionId, roomId, id);
    if (removed(rootId)) return undefined;
    const thread = room?.getThread?.(rootId);
    const root = thread?.rootEvent ?? room?.findEventById?.(rootId);
    const byNotice = new Map<string | ThreadSummaryInfo, ThreadSummaryInfo>();
    const revision = ({ replacingEventId, eventTs }: ThreadSummaryInfo = {}) =>
      replacingEventId && eventTs !== undefined
        ? { eventId: replacingEventId, ts: eventTs }
        : undefined;
    for (const info of [
      ...(evidence.get(key) ?? []),
      ...localTitles(roomId, rootId),
      resolveThreadSummaryInfo({ thread }),
      getBundledTitle(room, root, removed),
    ]) {
      if (!info?.summaryText || removed(info.eventId) || removed(info.replacingEventId)) continue;
      const notice = info.eventId ?? info;
      const prior = byNotice.get(notice);
      const order = compareReplacementRevision(revision(info), revision(prior));
      if (order >= 0)
        byNotice.set(notice, order ? info : (pickLatestThreadSummaryInfo(prior, info) ?? info));
    }
    const info = pickLatestThreadSummaryInfo(...byNotice.values());
    selected.set(key, info);
    return info;
  };
};
