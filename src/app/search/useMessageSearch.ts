import { useCallback, useSyncExternalStore } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import {
  EventType,
  type IEventWithRoomId,
  type IResultContext,
  type ISearchRequestBody,
  type ISearchResponse,
  type ISearchResult,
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
  projectSearchHit,
  searchThreadKey,
  searchThreadTitles,
  type SearchResultOpenTarget,
} from './searchResultOpenTarget';
import { getSearchResultEffectiveContent } from './searchResultPreview';
import { recallTextTier, type RecallQuery } from './recallIndex';
import { trimReplyFromBody } from '../matrix/room';
import { splitSearchTerms } from './searchWords';

/** One server search hit with the messages around it. */
export type ResultItem = {
  event: IEventWithRoomId;
  context: IResultContext;
  /** The server's relevance score for this hit. */
  rank: number;
  editedAway?: boolean;
  threadSummary?: ThreadSummaryInfo;
  target?: SearchResultOpenTarget;
  authorize?: () => boolean;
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

const editTarget = (result: ISearchResult): string | undefined => {
  const relation = result.result.content?.['m.relates_to'];
  return relation?.rel_type === RelationType.Replace && typeof relation.event_id === 'string'
    ? relation.event_id
    : undefined;
};

/**
 * How well a hit shows its message's latest text: the original with its latest edit bundled
 * knows it for sure, an edit is at least newer than the original, and a bare original may be
 * outdated.
 */
const freshness = (result: ISearchResult): number => {
  if (editTarget(result) !== undefined) return 1;
  return getSameSenderBundledEdit(result.result) ? 2 : 0;
};

/**
 * One result per message: a message and the edits its sender made to it collapse into the hit
 * that shows its latest text, kept where the server ranked it. An edit by someone else is not
 * that message's text, so it stays a result of its own.
 */
export const deduplicateResults = (results: ISearchResult[]): ISearchResult[] => {
  const keyOf = (result: ISearchResult) =>
    [
      result.result.room_id,
      editTarget(result) ?? result.result.event_id,
      result.result.sender,
    ].join('\u0000');
  const winners = new Map<string, ISearchResult>();
  results.forEach((result) => {
    const key = keyOf(result);
    const current = winners.get(key);
    if (
      !current ||
      freshness(result) > freshness(current) ||
      (freshness(result) === freshness(current) &&
        result.result.origin_server_ts > current.result.origin_server_ts)
    ) {
      winners.set(key, result);
    }
  });
  const kept = new Set(winners.values());
  return results.filter((result) => kept.has(result));
};

const bodyOf = (content: unknown): string => {
  const body = (content as { body?: unknown } | undefined)?.body;
  return typeof body === 'string' ? body : '';
};

// Servers can index a message's first text even after an edit changes it.
const wasEditedAway = (result: ISearchResult, words: string[]) => {
  const event = result.result;
  if (!getSameSenderBundledEdit(event) || editTarget(result) !== undefined) return false;
  return (
    findFirstHighlight(bodyOf(event.content), words) >= 0 &&
    findFirstHighlight(bodyOf(getSearchResultEffectiveContent(event)), words) < 0
  );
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
  roomEvents: ISearchResponse['search_categories']['room_events'],
  searchTerm: string
): MessageSearchPage => {
  const results = roomEvents.results ?? [];
  const shown = deduplicateResults(
    results.filter(({ result }) => !isToolApprovalContent(result.type, result.content ?? {}))
  );
  const words = splitSearchTerms(searchTerm);
  return {
    highlights: roomEvents.highlights ?? [],
    groups: groupByRoom(
      shown.map((hit) => ({
        rank: hit.rank,
        event: hit.result,
        context: hit.context,
        editedAway: wasEditedAway(hit, words),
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
  sessionId?: string
): MessageSearchPage[] => {
  const itemsOn = (page: MessageSearchPage) => page.groups.flatMap(({ items }) => items);
  const placed = new Map(
    pages
      .flatMap(itemsOn)
      .map((item) => [item, projectSearchHit(item.event, getRoom(item.event.room_id), sessionId)])
  );
  const getSummary = searchThreadTitles(placed.values(), sessionId, getRoom, (roomId, rootId) => [
    titles.get(roomId)?.get(rootId),
  ]);
  const listed = new Set<string>();
  return pages.map((page) => {
    const items = itemsOn(page);
    const kept = items.flatMap((item) => {
      const hit = placed.get(item);
      if (!hit) return [];
      const { event, target } = hit;
      const root = target.threadTitle ? target.threadRootId : undefined;
      const key = root && searchThreadKey(event.room_id, root);
      if (key && listed.has(key)) return [];
      const threadSummary = root ? getSummary(event.room_id, root) : undefined;
      if (
        searchHitTier(
          query,
          hit,
          item.editedAway && event === item.event,
          threadSummary?.summaryText,
          'page'
        ) === undefined
      )
        return [];
      if (key) listed.add(key);
      if (!target.threadRootId && event === item.event) return [item];
      return [
        {
          ...item,
          event,
          target,
          threadSummary,
          ...(root && { authorize: () => !hit.isRemoved() }),
        },
      ];
    });
    const dropped = items.length - kept.length;
    return dropped || kept.some((item, index) => item !== items[index])
      ? { ...page, groups: groupByRoom(kept), hidden: page.hidden + dropped }
      : page;
  });
};

/** Undefined hides the hit; zero is still a valid unquoted server result. */
export const searchHitTier = (
  query: RecallQuery,
  { event, target, content }: NonNullable<ReturnType<typeof projectSearchHit>>,
  editedAway: boolean | undefined,
  title: string | undefined,
  surface: 'page' | 'palette'
) => {
  const body = event.unsigned?.redacted_because ? '' : trimReplyFromBody(bodyOf(content));
  const tier = recallTextTier(query, title ?? body, !!target.threadTitle);
  if (query.strict) return tier && (!editedAway || title) ? tier : undefined;
  if (!editedAway) return tier;
  if (!title) return undefined;
  return (
    surface === 'palette' ? tier : findFirstHighlight(title, splitSearchTerms(query.text)) >= 0
  )
    ? tier
    : undefined;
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
      return projectMessageSearchPage(response.search_categories.room_events, searchTerm);
    },
  });
};
