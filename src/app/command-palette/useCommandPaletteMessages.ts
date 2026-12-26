import { recallRoomVisible, recallTargetKey } from '../search/recallSources';
import { recallTextTier, type RecallQuery } from '../search/recallIndex';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useQueries, type UseQueryResult } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { type IEventWithRoomId, MsgType, type Room } from 'matrix-js-sdk';
import { useIgnoredUsers } from '../matrix/hooks/useIgnoredUsers';
import {
  isAllThreadsEventRemoved,
  subscribeAllThreadsInvalidation,
} from '../event-store/cache/eventRepository';
import type { TFunction } from 'i18next';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useLoadedRoomMembers } from '../matrix/hooks/useLoadedRoomMembers';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { allRoomsAtom } from '../matrix/state/roomList';
import { getMxIdLocalPart } from '../matrix/matrix';
import { getMemberDisplayName, trimReplyFromBody } from '../matrix/room';
import { stripPreviewMarkdown } from '../event-store/threads/threadMessagePreview';
import {
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} from '../event-store/threads/threadSummaryState';
import { getVisibleThreadEventBodyPreviewText } from '../event-store/threads/threadUtils';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
  getCrossRoomThreadRootsForEvent,
} from '../threads/cross-room/crossRoomThreadIndex';
import { findFirstHighlight } from '../search/highlightRegex';
import {
  fetchSearchHitThread,
  getSearchResultOpenTarget,
  hasBundledThread,
  resolveSearchThreadTitle,
  resolveSyncSearchHitThread,
  type SearchResultOpenTarget,
} from '../search/searchResultOpenTarget';
import {
  getSearchResultBodySnippet,
  getSearchResultRevision,
  getSearchResultPreviewText,
} from '../search/searchResultPreview';
import { useMessageSearch } from '../search/useMessageSearch';
import { useOpenSearchResult } from '../search/useOpenSearchResult';
import { getCommandPaletteSearchPagePath } from './commandPaletteActions';
import type { CommandPaletteMessageItem } from './commandPaletteTypes';

/** How long typing has to pause before the server is asked. */
export const COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS = 250;

// Enough text around the first match to fill one line of a wide palette.
const SNIPPET_CHARS = 120;
// The part of a long message around its first match that loses its Markdown syntax.
const PLAIN_SOURCE_CHARS = 2000;
const PLAIN_TEXT_TYPES: readonly unknown[] = [MsgType.Text, MsgType.Notice, MsgType.Emote];
// A phone's row shows about 40 characters of a snippet before its ellipsis.
const MATCH_LEAD_CHARS = 20;

const collectQueryData = <T>(results: UseQueryResult<T>[]) => results.map((r) => r.data);

const getRootPreview = (room: Room | null | undefined, rootId: string, fallback?: string) => {
  const root = room?.getThread?.(rootId)?.rootEvent ?? room?.findEventById?.(rootId);
  return root?.isRedacted?.() ? '' : getVisibleThreadEventBodyPreviewText(root) || fallback || '';
};

/**
 * The snippet from a few words before its first match, after an ellipsis, when the match comes
 * later: a short message is not cut around its match, and in either direction the row's ending
 * ellipsis would hide a match far from the start.
 */
const leadToFirstMatch = (snippet: string, highlights: string[]): string => {
  const first = findFirstHighlight(snippet, highlights);
  if (first <= MATCH_LEAD_CHARS) return snippet;
  // From the first word that starts in the lead, so no word is cut.
  const space = snippet.indexOf(' ', first - MATCH_LEAD_CHARS);
  return `…${snippet.slice(space >= 0 && space < first ? space + 1 : first)}`;
};

const plainText = (body: string, highlights: string[]) =>
  stripPreviewMarkdown(getSearchResultBodySnippet(body, highlights, PLAIN_SOURCE_CHARS))
    .replace(/\s+/g, ' ')
    .trim();

export type CommandPaletteMessageStatus = 'idle' | 'loading' | 'error' | 'done';

/** The server's message search for the palette's text, with what the Messages section shows. */
export type CommandPaletteMessages = {
  status: CommandPaletteMessageStatus;
  /** The first page of hits for the current text, newest first; never an older text's hits. */
  items: (CommandPaletteMessageItem & {
    onSelect?: () => void;
    openRecall?: () => Promise<boolean>;
  })[];
  /** The user is in encrypted rooms, whose messages the server cannot search. */
  encryptedRooms: boolean;
  /** Opens the full message search page for `term`. */
  openSearchPage: (term: string) => void;
};

/** A hook that searches messages for `text` while `enabled`; the palette calls it every render. */
export type UseCommandPaletteMessages = (
  text: string,
  enabled: boolean,
  query: RecallQuery
) => CommandPaletteMessages;

/** `text` once it has stayed the same for `delayMs`; emptied text settles at once. */
export const useSettledText = (text: string, delayMs: number): string => {
  const [settled, setSettled] = useState('');
  useEffect(() => {
    if (text === '') {
      setSettled('');
      return undefined;
    }
    const timer = setTimeout(() => setSettled(text), delayMs);
    return () => clearTimeout(timer);
  }, [text, delayMs]);
  return settled;
};

export const hasEncryptedRooms = (
  rooms: readonly (Pick<Room, 'hasEncryptionStateEvent'> | null | undefined)[]
): boolean => rooms.some((room) => room?.hasEncryptionStateEvent() ?? false);

/**
 * Server message search for the command palette. It asks once typing pauses, only while the
 * Messages section is on screen, and reports a newer text as loading instead of showing the
 * hits of an older one; the query it replaces aborts its request.
 */
export const useCommandPaletteMessages: UseCommandPaletteMessages = (_text, enabled, query) => {
  const client = useMatrixClient();
  const userId = client.getUserId();
  const sessionId = useActiveSession()?.sessionId;
  const { t } = useTranslation();
  const navigate = useNavigate();
  const open = useOpenSearchResult();
  const roomIds = useAtomValue(allRoomsAtom);
  const threadIndex = useAtomValue(crossRoomThreadIndexAtom);
  const term = query.text;
  const ignored = useIgnoredUsers();
  const settled = useSettledText(term, COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS);
  // While the text has not settled no query is observed, so an older one still in flight aborts.
  const search = useMessageSearch({
    term: enabled && settled === term ? term : undefined,
    palette: true,
  });

  let status: CommandPaletteMessageStatus = 'done';
  if (!term) status = 'idle';
  else if (settled !== term || search.isPending) status = 'loading';
  else if (search.isError) status = 'error';

  const page = status === 'done' ? search.data?.pages[0] : undefined;
  const pageRoomIds = useMemo(() => [...new Set(page?.groups.map((g) => g.roomId))], [page]);
  useLoadedRoomMembers(client, pageRoomIds);
  const [summaryMaps, setSummaryMaps] =
    useState<ReadonlyMap<string, ReturnType<typeof getThreadSummaryStateSnapshot>>>();
  useEffect(() => {
    if (!sessionId || !pageRoomIds.length) return undefined;
    const update = () =>
      setSummaryMaps(
        new Map(pageRoomIds.map((id) => [id, getThreadSummaryStateSnapshot(sessionId, id)]))
      );
    const unsubs = pageRoomIds.map((id) => subscribeToThreadSummaryState(sessionId, id, update));
    update();
    pageRoomIds.forEach((id) => void ensureThreadSummaryStateLoaded(sessionId, id));
    return () => unsubs.forEach((stop) => stop());
  }, [pageRoomIds, sessionId]);

  const { syncHits, editFetches } = useMemo(() => {
    const seen = new Map<string, number>();
    const fetches: [string, string][] = [];
    if (!page) return { syncHits: [], editFetches: fetches };
    const hits = page.groups.flatMap(({ roomId, items: groupHits }) => {
      const room = client.getRoom(roomId);
      const summaries =
        summaryMaps?.get(roomId) ?? getThreadSummaryStateSnapshot(sessionId, roomId);
      return groupHits.map(({ event }) => {
        const target = getSearchResultOpenTarget(event);
        const { mainEventId: id } = target;
        const editKey = getCrossRoomThreadIndexKey(roomId, id);
        const isRoot = threadIndex.entries.has(editKey) || summaries.has(id);
        let sync = resolveSyncSearchHitThread(event, target, room, isRoot);
        let fetchIdx: number | undefined;
        if (sync.needsFetch) {
          const [rev] = getCrossRoomThreadRootsForEvent(threadIndex, roomId, id);
          if (rev) sync = { threadRootId: rev, isThreadTitle: summaries.get(rev)?.eventId === id };
          else {
            fetchIdx = seen.get(editKey) ?? fetches.push([roomId, id]) - 1;
            seen.set(editKey, fetchIdx);
          }
        }
        return { roomId, room, summaries, event, target, sync, fetchIdx };
      });
    });
    return { syncHits: hits, editFetches: fetches };
  }, [client, page, sessionId, summaryMaps, threadIndex]);

  const editData = useQueries({
    queries: editFetches.map(([roomId, eventId]) => ({
      queryKey: ['search-edit-thread', userId, roomId, eventId] as const,
      enabled: typeof client.fetchRoomEvent === 'function',
      staleTime: Infinity,
      retry: false,
      queryFn: () => fetchSearchHitThread(client, roomId, eventId, sessionId),
    })),
    combine: collectQueryData,
  });

  const sources = useMemo(
    () =>
      syncHits.map(({ event, target }) => {
        const { edit, content } = getSearchResultRevision(event);
        return {
          content,
          ids: [event.event_id, target.mainEventId, edit?.event_id],
          redacted: !!(event.unsigned?.redacted_because || edit?.unsigned?.redacted_because),
        };
      }),
    [syncHits]
  );
  const withdrawn = (i: number) => {
    const { room, roomId } = syncHits[i]!;
    const { ids, redacted } = sources[i]!;
    return (
      !room ||
      redacted ||
      ids.some(
        (id) =>
          id &&
          (isKnownRedactedEventId(room, id) ||
            (sessionId && isAllThreadsEventRemoved(sessionId, roomId, id)))
      )
    );
  };
  const removed = useSyncExternalStore(
    useCallback(
      (notify) => (sessionId ? subscribeAllThreadsInvalidation(sessionId, notify) : () => {}),
      [sessionId]
    ),
    () => syncHits.map((_, i) => (withdrawn(i) ? '1' : '0')).join('')
  );
  const items: CommandPaletteMessages['items'] = (() => {
    const highlights = page?.highlights ?? [];
    const rootHits = new Map<string, IEventWithRoomId>();
    syncHits.forEach(({ roomId, event }) => {
      if (hasBundledThread(event.unsigned)) {
        rootHits.set(getCrossRoomThreadIndexKey(roomId, event.event_id), event);
      }
    });
    const candidates = new Map<string, CommandPaletteMessages['items'][number]>();
    syncHits.forEach(({ roomId, room, summaries, event, target, sync, fetchIdx }, i) => {
      if (
        !room ||
        !roomIds.includes(roomId) ||
        ignored.includes(event.sender) ||
        removed[i] === '1' ||
        !recallRoomVisible(client, room)
      )
        return;
      const { content } = sources[i]!;
      const edit = fetchIdx !== undefined ? editData[fetchIdx] : undefined;
      const rootId = sync.threadRootId ?? edit?.threadRootId;
      const isTitle = Boolean(sync.isThreadTitle || edit?.threadTitle);
      const key = rootId && getCrossRoomThreadIndexKey(roomId, rootId);
      const entry = key ? threadIndex.entries.get(key) : undefined;
      const info = entry?.threadRecord.presentation.summaryInfo;
      const title =
        rootId && key
          ? resolveSearchThreadTitle(room, rootHits.get(key), rootId, summaries, info)
          : '';
      const { mainEventId: id } = target;
      const openTarget: SearchResultOpenTarget = rootId
        ? { mainEventId: id, threadRootId: rootId, ...(isTitle ? { threadTitle: true } : {}) }
        : target;
      const rowId = recallTargetKey(
        isTitle && rootId ? 'title' : 'message',
        roomId,
        isTitle && rootId ? rootId : id
      );
      if (candidates.has(rowId)) return;
      const body = typeof content?.body === 'string' ? trimReplyFromBody(content.body) : '';
      const text = (isTitle && title) || body;
      const tier = recallTextTier(query, text, isTitle);
      if (query.strict && !tier) return;
      const openHit = () =>
        open(roomId, openTarget, {
          authorize: () =>
            recallRoomVisible(client, room) && !client.isUserIgnored(event.sender) && !withdrawn(i),
        });
      candidates.set(rowId, {
        id: rowId,
        kind: 'message',
        recallRank: {
          key: rowId,
          start: 0,
          ts: event.origin_server_ts,
          tier,
          score: 0,
        },
        openRecall: openHit,
        senderName:
          (room && getMemberDisplayName(room, event.sender)) ??
          getMxIdLocalPart(event.sender) ??
          event.sender,
        roomName: room?.name ?? roomId,
        threadName:
          rootId && !isTitle
            ? title || (rootId === id ? '' : getRootPreview(room, rootId, entry?.rootPreviewText))
            : undefined,
        snippet:
          isTitle && title
            ? title
            : leadToFirstMatch(
                getSearchResultBodySnippet(
                  (PLAIN_TEXT_TYPES.includes(content?.msgtype) && plainText(text, highlights)) ||
                    getSearchResultPreviewText(event, highlights, t, content),
                  highlights,
                  SNIPPET_CHARS
                ),
                highlights
              ),
        highlights,
        timestamp: event.origin_server_ts,
        onSelect: () => {
          void openHit();
        },
      });
    });
    return [...candidates.values()];
  })();

  const encryptedRooms = useMemo(
    () => hasEncryptedRooms(roomIds.map((roomId) => client.getRoom(roomId))),
    [client, roomIds]
  );

  return {
    status,
    items,
    encryptedRooms,
    openSearchPage: (searchTerm) => navigate(getCommandPaletteSearchPagePath(searchTerm)),
  };
};
