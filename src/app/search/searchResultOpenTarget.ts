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

export type SearchHitThread = { threadRootId: string; threadTitle?: true; titleSender?: string };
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
  isKnownRoot = false
): Partial<SearchHitThread> & { needsFetch?: true } => {
  const { mainEventId: id, threadRootId, threadTitle } = target;
  if (threadRootId) return { threadRootId, threadTitle };
  const knownRoot = isKnownRoot || Boolean(room?.getThread?.(id));
  if (id === event.event_id)
    return knownRoot || hasBundledThread(event.unsigned) ? { threadRootId: id } : {};
  const loaded = inspectLoaded(room, id, knownRoot);
  return loaded ?? (knownRoot ? { threadRootId: id } : loaded === null ? {} : { needsFetch: true });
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

/** Project title evidence once; the same removal check can be repeated when opening a row. */
export const projectSearchHit = (
  event: IEventWithRoomId,
  room: MaybeRoom,
  sessionId?: string,
  placement?: Partial<SearchHitThread>
) => {
  const raw = getSearchResultOpenTarget(event);
  const { threadRootId, threadTitle, titleSender } =
    placement ?? resolveSyncSearchHitThread(event, raw, room);
  const target = threadRootId ? { ...raw, threadRootId, ...(threadTitle && { threadTitle }) } : raw;
  const id = target.mainEventId;
  const { content, edit } = getSearchResultRevision(event);
  const removed = (eventId?: string) =>
    isSearchEventRemoved(room, sessionId, event.room_id, eventId);
  const editRemoved = () => !!edit?.unsigned?.redacted_because || removed(edit?.event_id);
  const strip = threadTitle && edit && editRemoved();
  const current = strip ? { ...event, unsigned: withoutRawReplacement(event).unsigned } : event;
  const isRemoved = () =>
    !!event.unsigned?.redacted_because ||
    [event.event_id, id, threadTitle && threadRootId].some(removed) ||
    (!strip && editRemoved());
  const standalone = threadTitle && id !== event.event_id;
  const revision = standalone
    ? room && titleSender
      ? threadEditRevision(room, id, titleSender, new MatrixEvent(event))
      : undefined
    : getReplacementRevision(event.sender, strip ? undefined : edit);
  if (threadTitle && (isRemoved() || (standalone && !revision))) return undefined;
  const effective = strip ? getSearchResultRevision(current).content : content;
  const summary = threadTitle
    ? getThreadSummaryEventInfo({
        getContent: () => effective,
        getId: () => id,
        getTs: () => revision?.ts ?? event.origin_server_ts,
        replacingEvent: () => (revision ? { getId: () => revision.eventId } : null),
      })
    : undefined;
  return { event: current, target, content: effective, summary, isRemoved };
};

type PlacedSearchHit = NonNullable<ReturnType<typeof projectSearchHit>>;

export const searchThreadKey = (roomId: string, rootId: string) => `${roomId}\u0000${rootId}`;

/** Use eligible detached evidence as a batch, independent of which hit supplies the row. */
export const searchThreadTitles = (
  hits: Iterable<PlacedSearchHit | undefined>,
  sessionId: string | undefined,
  getRoom: (roomId: string) => MaybeRoom,
  localTitles: (roomId: string, rootId: string) => (ThreadSummaryInfo | undefined)[]
) => {
  const evidence = new Map<string, PlacedSearchHit[]>();
  for (const hit of hits) {
    if (!hit) continue;
    const { event, target } = hit;
    const root = target.threadTitle
      ? target.threadRootId
      : hasBundledThread(event.unsigned) && event.event_id;
    if (!root) continue;
    const key = searchThreadKey(event.room_id, root);
    const batch = evidence.get(key);
    if (batch) batch.push(hit);
    else evidence.set(key, [hit]);
  }
  const selected = new Map<string, ThreadSummaryInfo | undefined>();
  return (roomId: string, rootId: string) => {
    const key = searchThreadKey(roomId, rootId);
    if (selected.has(key)) return selected.get(key);
    const room = getRoom(roomId);
    const removed = (id?: string) => isSearchEventRemoved(room, sessionId, roomId, id);
    if (removed(rootId)) return undefined;
    const thread = room?.getThread?.(rootId);
    const localRoot = thread?.rootEvent ?? room?.findEventById?.(rootId);
    const batch = evidence.get(key) ?? [];
    const candidates = [
      ...batch.map(({ summary }) => summary),
      ...localTitles(roomId, rootId),
      resolveThreadSummaryInfo({ thread }),
      getBundledTitle(room, localRoot, removed),
      ...batch.map(({ event, target, isRemoved }) =>
        !target.threadTitle && !isRemoved()
          ? getBundledTitle(room, new MatrixEvent(event), removed)
          : undefined
      ),
    ].filter(
      (title): title is ThreadSummaryInfo =>
        !!title && !removed(title.eventId) && !removed(title.replacingEventId)
    );
    // An edit supersedes only its own notice; independent notices still compete as a batch.
    const edits = new Map<string, ReplacementRevision>();
    for (const { eventId, replacingEventId, eventTs } of candidates) {
      if (!eventId || !replacingEventId || eventTs === undefined) continue;
      const revision = { eventId: replacingEventId, ts: eventTs };
      if (compareReplacementRevision(revision, edits.get(eventId)) > 0)
        edits.set(eventId, revision);
    }
    const info = pickLatestThreadSummaryInfo(
      ...candidates.filter(
        ({ eventId, replacingEventId }) =>
          !eventId || edits.get(eventId)?.eventId === replacingEventId
      )
    );
    selected.set(key, info);
    return info;
  };
};
