import { IEventWithRoomId, MatrixClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { isAllThreadsEventRemoved } from '../event-store/cache/eventRepository';
import { getBundledThreadPreviews } from '../event-store/threads/threadBundledPreviews';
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

export const hasBundledThread = (unsigned: unknown): boolean => {
  const rels = isRecord(unsigned) ? unsigned['m.relations'] : undefined;
  return isRecord(rels) && Boolean(rels[RelationType.Thread] ?? rels[LEGACY_THREAD_REL]);
};

const getBundledTitle = (
  room: MaybeRoom,
  root: MatrixEvent | null | undefined,
  removed?: (id: string) => boolean
) => {
  if (typeof room?.getThread !== 'function' || typeof root?.getId !== 'function') return undefined;
  const { title, fallbackTitle } = getBundledThreadPreviews(room, root);
  return pickLatestThreadSummaryInfo(
    ...[title, fallbackTitle].map((notice) => {
      const id = notice?.getId();
      if (!notice || (id && removed?.(id))) return undefined;
      const info = getThreadSummaryEventInfo(notice);
      const editId = info?.replacingEventId;
      return editId && removed?.(editId)
        ? getThreadSummaryEventInfo(new MatrixEvent(withoutRawReplacement(notice.event)))
        : info;
    })
  );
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
  target: SearchResultOpenTarget,
  room: MaybeRoom,
  sessionId?: string,
  originalSender?: string
) => {
  const { mainEventId: id, threadTitle, threadRootId } = target;
  const { content, edit } = getSearchResultRevision(event);
  const removed = (eventId?: string) =>
    isSearchEventRemoved(room, sessionId, event.room_id, eventId);
  const editRemoved = () => !!edit?.unsigned?.redacted_because || removed(edit?.event_id);
  const strippedEdit = Boolean(threadTitle && edit && editRemoved());
  const current = strippedEdit
    ? { ...event, unsigned: withoutRawReplacement(event).unsigned }
    : event;
  const isRemoved = () =>
    !!event.unsigned?.redacted_because ||
    [event.event_id, id, threadTitle && threadRootId].some(removed) ||
    (!strippedEdit && editRemoved());
  const standalone = id !== event.event_id;
  const revision = standalone
    ? getReplacementRevision(originalSender, event)
    : getReplacementRevision(event.sender, strippedEdit ? undefined : edit);
  if (threadTitle && (isRemoved() || (standalone && (!originalSender || !revision))))
    return undefined;
  const effective = strippedEdit ? getSearchResultRevision(current).content : content;
  const isTitle = threadTitle && isThreadSummaryContent(effective);
  const summary = isTitle
    ? getThreadSummaryEventInfo({
        getContent: () => effective,
        getId: () => id,
        getTs: () => revision?.ts ?? event.origin_server_ts,
        replacingEvent: () => (revision ? { getId: () => revision.eventId } : null),
      })
    : undefined;
  // A complete accepted replacement can withdraw a title; abbreviated wire text cannot.
  const withdrawal =
    threadTitle &&
    !isTitle &&
    typeof effective.msgtype === 'string' &&
    isRecord((standalone ? event : edit)?.content?.['m.new_content'])
      ? revision
      : undefined;
  return {
    event: current,
    target: withdrawal ? { mainEventId: id, threadRootId } : target,
    content: effective,
    summary,
    withdrawal,
    strippedEdit,
    isRemoved,
  };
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
    const root =
      target.threadTitle || hit.withdrawal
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
    const withdrawals = new Map<string, ReplacementRevision>();
    for (const {
      target: { mainEventId },
      withdrawal,
    } of batch) {
      if (withdrawal && compareReplacementRevision(withdrawal, withdrawals.get(mainEventId)) > 0)
        withdrawals.set(mainEventId, withdrawal);
    }
    const info = pickLatestThreadSummaryInfo(
      ...[
        ...batch.map(({ summary }) => summary),
        ...localTitles(roomId, rootId),
        resolveThreadSummaryInfo({ thread }),
        getBundledTitle(room, localRoot, removed),
        ...batch.map(({ event, target, withdrawal, isRemoved }) =>
          !target.threadTitle && !withdrawal && !isRemoved()
            ? getBundledTitle(room, new MatrixEvent(event), removed)
            : undefined
        ),
      ].filter((title) => {
        if (!title || removed(title.eventId) || removed(title.replacingEventId)) return false;
        const withdrawal = title.eventId ? withdrawals.get(title.eventId) : undefined;
        return (
          !withdrawal ||
          compareReplacementRevision(
            title.eventTs === undefined
              ? undefined
              : { ts: title.eventTs, eventId: title.replacingEventId ?? '' },
            withdrawal
          ) > 0
        );
      })
    );
    selected.set(key, info);
    return info;
  };
};
