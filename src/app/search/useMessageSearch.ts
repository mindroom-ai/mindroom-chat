import { useCallback, useSyncExternalStore } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import {
  EventType,
  type IEventWithRoomId,
  type IResultContext,
  type ISearchRequestBody,
  type ISearchResponse,
  RelationType,
  type Room,
  SearchOrderBy,
} from 'matrix-js-sdk';
import {
  getAllThreadsRevision,
  subscribeAllThreadsInvalidation,
} from '../event-store/cache/eventRepository';
import type { ThreadSummaryStateMaps } from '../event-store/threads/threadSummaryState';
import { getSameSenderBundledEdit } from '../matrix/editEvent';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { isToolApprovalContent } from '../matrix/protocol/toolApproval';
import { findFirstHighlight } from './highlightRegex';
import {
  getSearchResultOpenTarget,
  projectSearchHit,
  type SearchHitAuthorization,
  type SearchHitOriginal,
  type SearchObservation,
  resolveSyncSearchHitThread,
  searchOriginals,
  searchThreadKey,
  searchThreadTitles,
  type SearchResultOpenTarget,
} from './searchResultOpenTarget';
import { recallTextTier, type RecallQuery } from './recallIndex';
import { trimReplyFromBody } from '../matrix/room';
import { splitSearchTerms } from './searchWords';

/** One server search hit with the messages around it. */
export type ResultItem = {
  event: IEventWithRoomId;
  context: IResultContext;
  /** The server's relevance score for this hit. */
  rank: number;
  threadSummary?: ThreadSummaryInfo;
  target?: SearchResultOpenTarget;
  authorize?: SearchHitAuthorization;
};

/** Consecutive hits from one room, in the order the server returned them. */
export type ResultGroup = { roomId: string; items: ResultItem[] };

type MessageSearchParams = {
  /** Undefined or blank keeps the search idle. */
  term?: string;
  order?: SearchOrderBy;
  /** Rooms to search; undefined searches every room the user is in. */
  rooms?: string[];
  senders?: string[];
};

export type MessageSearchPage = {
  highlights: string[];
  groups: ResultGroup[];
  /** The server's total of hits for the search, when it gives one. */
  count?: number;
  /** Hits of this page left out: older versions of a message, texts edited away, retitles, approval cards. */
  hidden: number;
  nextToken?: string;
};

const PAGE_LIMIT = 20;

const editTarget = (event: IEventWithRoomId) =>
  event.content?.['m.relates_to']?.rel_type === RelationType.Replace
    ? event.content['m.relates_to'].event_id
    : undefined;

const freshness = (event: IEventWithRoomId) =>
  editTarget(event) ? 1 : getSameSenderBundledEdit(event) ? 2 : 0;

/** Ordinary messages retain their existing ranked deduplication; titles use the title picker. */
export const deduplicateSearchHits = <T>(
  hits: T[],
  eventOf: (hit: T) => IEventWithRoomId,
  isTitle?: (hit: T) => boolean
) => {
  const winners = new Map<string, T>();
  for (const hit of hits) {
    if (isTitle?.(hit)) continue;
    const event = eventOf(hit);
    const key = [event.room_id, editTarget(event) ?? event.event_id, event.sender].join('\u0000');
    const prior = winners.get(key);
    const current = prior && eventOf(prior);
    if (
      !current ||
      freshness(event) > freshness(current) ||
      (freshness(event) === freshness(current) && event.origin_server_ts > current.origin_server_ts)
    )
      winners.set(key, hit);
  }
  const kept = new Set(winners.values());
  return hits.filter((hit) => isTitle?.(hit) || kept.has(hit));
};

const bodyOf = (content: unknown): string => {
  const body = (content as { body?: unknown } | undefined)?.body;
  return typeof body === 'string' ? body : '';
};

/** Starts a new group whenever the room changes, so the order of the results is kept. */
const groupByRoom = (items: readonly ResultItem[]): ResultGroup[] => {
  const groups: ResultGroup[] = [];
  items.forEach((item) => {
    const roomId = item.event.room_id;
    const group = groups.at(-1);
    if (group?.roomId === roomId) group.items.push(item);
    else groups.push({ roomId, items: [item] });
  });
  return groups;
};

export const projectMessageSearchPage = (
  roomEvents: ISearchResponse['search_categories']['room_events']
): MessageSearchPage => {
  const results = roomEvents.results ?? [];
  const shown = results.filter(
    ({ result }) => !isToolApprovalContent(result.type, result.content ?? {})
  );
  return {
    highlights: roomEvents.highlights ?? [],
    groups: groupByRoom(
      shown.map((hit) => ({
        rank: hit.rank,
        event: hit.result,
        context: hit.context,
      }))
    ),
    count: roomEvents.count,
    hidden: results.length - shown.length,
    nextToken: roomEvents.next_batch,
  };
};

/**
 * One title per thread over all pages: each retitle is a notice of its own, so a word in every
 * title listed the thread once per title. The first stays where the server ranked it; the rest
 * count as hidden. What people and agents wrote stays one hit per message. Quotes have to be in
 * the resolved title, which is the one shown. A later page can carry a newer title than the
 * hit that supplies its ranked position.
 */
export const collapseThreadTitleHits = (
  pages: readonly MessageSearchPage[],
  query: RecallQuery,
  titles: ThreadSummaryStateMaps,
  getRoom: (roomId: string) => Room | null = () => null,
  sessionId?: string,
  cachedOriginals?: ReadonlyMap<string, SearchHitOriginal>
): MessageSearchPage[] => {
  const rawPages = pages.map(({ groups }) => groups.flatMap(({ items }) => items));
  const project = (observed?: SearchObservation) => {
    const originalFor = searchOriginals(rawPages.flat(), observed, cachedOriginals);
    return rawPages.map((items) =>
      items.flatMap((item) => {
        const { event } = item;
        const room = getRoom(event.room_id);
        const target = getSearchResultOpenTarget(event);
        const original = originalFor(event.room_id, target.mainEventId);
        const placement = resolveSyncSearchHitThread(event, target, room, false, original);
        const hit = projectSearchHit(event, room, sessionId, placement, original);
        return hit ? [{ ...hit, item }] : [];
      })
    );
  };
  const { matches } = matchRankedSearchHits(
    project,
    query,
    'page',
    sessionId,
    getRoom,
    (roomId, rootId) => [sessionId ? undefined : titles.get(roomId)?.get(rootId)]
  );
  return pages.map((page, index) => {
    const kept = (matches[index] ?? []).map(
      ({ hit: { item, event, target }, title, authorize }): ResultItem => ({
        ...item,
        event,
        target,
        threadSummary: title,
        authorize,
      })
    );
    return {
      ...page,
      groups: groupByRoom(kept),
      hidden: page.hidden + (rawPages[index]?.length ?? 0) - kept.length,
    };
  });
};

type PlacedHit = NonNullable<ReturnType<typeof projectSearchHit>>;

/** Share the batch that supplies matching, display, and Open's final authorization. */
export const matchRankedSearchHits = <T extends PlacedHit>(
  project: (observed?: SearchObservation) => T[][],
  query: RecallQuery,
  surface: 'page' | 'palette',
  sessionId: string | undefined,
  getRoom: (roomId: string) => Room | null,
  localTitles: (roomId: string, id: string) => (ThreadSummaryInfo | undefined)[]
) => {
  const pages = project();
  const summaryFor = (batch: T[][]) =>
    searchThreadTitles(batch.flat(), sessionId, getRoom, localTitles);
  const getSummary = summaryFor(pages);
  const titleOf = ({ event, target }: T, get: typeof getSummary) =>
    target.threadTitle && target.threadRootId ? get(event.room_id, target.threadRootId) : undefined;
  const listed = new Set<string>();
  const matches = pages.map((hits, index) =>
    deduplicateSearchHits(
      hits,
      (hit) => hit.event,
      (hit) => !!hit.target.threadTitle
    ).flatMap((hit) => {
      const { event, target } = hit;
      const root = target.threadTitle ? target.threadRootId : undefined;
      const key = root && searchThreadKey(event.room_id, root);
      if (key && listed.has(key)) return [];
      const title = titleOf(hit, getSummary);
      const tier = searchHitTier(query, hit, title, surface);
      if (tier === undefined) return [];
      if (key) listed.add(key);
      const authorize: SearchHitAuthorization = (original) => {
        if (!hit.authorize(title) || original === false) return false;
        if (!root && original === undefined) return true;
        const current = project(
          original === undefined
            ? undefined
            : {
                roomId: event.room_id,
                id: target.mainEventId,
                original,
              }
        );
        const row = current[index]?.find(({ raw }) => raw === hit.raw);
        return (
          !!row &&
          searchHitTier(query, row, titleOf(row, summaryFor(current)), surface) !== undefined
        );
      };
      return [{ hit, title, tier, authorize }];
    })
  );
  return { hits: pages.flat(), matches, getSummary };
};

/** Undefined hides the hit; zero is still a valid unquoted server result. */
const searchHitTier = (
  query: RecallQuery,
  { event, target, content, original, summary, stripped }: PlacedHit,
  title: ThreadSummaryInfo | undefined,
  surface: 'page' | 'palette'
) => {
  const words = splitSearchTerms(query.text);
  const latest = title?.summaryText;
  const body = trimReplyFromBody(bodyOf(content));
  const tier = recallTextTier(query, latest ?? body, !!target.threadTitle);
  if (query.strict) return tier || undefined;
  const matches = (text: string) => findFirstHighlight(text, words) >= 0;
  const sameNoticeEdit = title?.eventId === target.mainEventId && title.replacingEventId;
  const revisedNotice =
    sameNoticeEdit &&
    (title.replacingEventId !== summary?.replacingEventId ||
      matches(bodyOf(original && original.content)));
  // Ordinary servers may find stems. Only re-match when there is contrary revision evidence.
  const editedAway =
    !editTarget(event) &&
    getSameSenderBundledEdit(event) &&
    matches(bodyOf(event.content)) &&
    !matches(body);
  if (!(stripped || revisedNotice || editedAway)) return tier;
  if (surface === 'palette' && target.threadTitle) return tier || undefined;
  return matches(latest ?? body) ? tier : undefined;
};

export const useSearchRemovalRevision = (sessionId: string | undefined, roomIds: string[]) =>
  useSyncExternalStore(
    useCallback(
      (notify) => (sessionId ? subscribeAllThreadsInvalidation(sessionId, notify) : () => {}),
      [sessionId]
    ),
    () => sessionId && getAllThreadsRevision(sessionId, roomIds)
  );

/** Server-side message search (`POST /search`), one page at a time. */
export const useMessageSearch = ({
  term,
  order = SearchOrderBy.Recent,
  rooms,
  senders,
}: MessageSearchParams) => {
  const mx = useMatrixClient();
  const searchTerm = term?.trim() ?? '';

  return useInfiniteQuery({
    queryKey: ['mindroom-message-search', mx.getUserId(), searchTerm, order, rooms, senders],
    enabled: searchTerm.length > 0,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage: MessageSearchPage) => lastPage.nextToken,
    // A newer term replaces this query, which then has no observer and aborts its request.
    queryFn: async ({ pageParam, signal }): Promise<MessageSearchPage> => {
      const body: ISearchRequestBody = {
        search_categories: {
          room_events: {
            search_term: searchTerm,
            // Servers also match room names and topics; Tuwunel ignores `keys`, so the filter
            // keeps the hits to messages.
            keys: ['content.body'],
            order_by: order,
            event_context: { before_limit: 0, after_limit: 0, include_profile: false },
            filter: { limit: PAGE_LIMIT, rooms, senders, types: [EventType.RoomMessage] },
          },
        },
      };
      const response = await mx.search({ body, next_batch: pageParam }, signal);
      return projectMessageSearchPage(response.search_categories.room_events);
    },
  });
};
