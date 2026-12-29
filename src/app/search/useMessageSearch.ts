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
  getSearchHitSummary,
  getSearchResultOpenTarget,
  hasBundledThread,
  isSearchHitRemoved,
  resolveSearchThreadSummary,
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

const searchHitText = (event: IEventWithRoomId): string =>
  event.unsigned?.redacted_because
    ? ''
    : trimReplyFromBody(bodyOf(getSearchResultEffectiveContent(event)));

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
  getRoom?: (roomId: string) => Room | null,
  sessionId?: string
): MessageSearchPage[] => {
  const keyOf = (roomId: string, id: string) => `${roomId}\u0000${id}`;
  const roots = new Map<string, IEventWithRoomId>();
  const threads = new Map<string, { rootId: string; hits: ResultItem[] }>();
  const projected = new Map<ResultItem, ResultItem | undefined>();
  const matches = ({ event, editedAway }: ResultItem, title?: string) =>
    (!!title || !editedAway) &&
    (!query.strict || !!recallTextTier(query, title ?? searchHitText(event)));

  for (const { roomId, items } of pages.flatMap((page) => page.groups)) {
    for (const item of items) {
      const { event } = item;
      if (hasBundledThread(event.unsigned)) roots.set(keyOf(roomId, event.event_id), event);
      const target = getSearchResultOpenTarget(event);
      if (!target.threadTitle || !target.threadRootId) continue;
      projected.set(item, undefined);
      if (isSearchHitRemoved(getRoom?.(roomId), sessionId, event, target)) continue;
      const key = keyOf(roomId, target.threadRootId);
      const thread = threads.get(key) ?? { rootId: target.threadRootId, hits: [] };
      thread.hits.push(item);
      threads.set(key, thread);
    }
  }
  for (const [key, { rootId, hits }] of threads) {
    const roomId = hits[0]!.event.room_id;
    const summary = resolveSearchThreadSummary(
      getRoom?.(roomId),
      roomId,
      roots.get(key),
      rootId,
      titles.get(roomId),
      sessionId,
      ...hits.map(({ event }) => getSearchHitSummary(event))
    );
    const first = hits.find((hit) => matches(hit, summary?.summaryText));
    if (first) projected.set(first, summary ? { ...first, threadSummary: summary } : first);
  }
  return pages.map((page) => {
    const items = page.groups.flatMap((group) => group.items);
    const kept = items.flatMap((item) => {
      const row = projected.has(item) ? projected.get(item) : matches(item) ? item : undefined;
      return row ? [row] : [];
    });
    const dropped = items.length - kept.length;
    return dropped || kept.some((item, index) => item !== items[index])
      ? { ...page, groups: groupByRoom(kept), hidden: page.hidden + dropped }
      : page;
  });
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
