import { recallRoomVisible, recallTargetKey } from '../search/recallSources';
import { recallTextTier, type RecallQuery } from '../search/recallIndex';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useQueries, type UseQueryResult } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { type IEventWithRoomId, MsgType, type Room } from 'matrix-js-sdk';
import { useIgnoredUsers } from '../matrix/hooks/useIgnoredUsers';
import type { TFunction } from 'i18next';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useLoadedRoomMembers } from '../matrix/hooks/useLoadedRoomMembers';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { allRoomsAtom } from '../matrix/state/roomList';
import { getMxIdLocalPart } from '../matrix/matrix';
import { getMemberDisplayName, trimReplyFromBody } from '../matrix/room';
import { stripPreviewMarkdown } from '../event-store/threads/threadMessagePreview';
import {
  getThreadSummaryStateSnapshot,
  useThreadSummaryStateMaps,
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
  projectSearchHit,
  searchThreadTitles,
  resolveSyncSearchHitThread,
} from '../search/searchResultOpenTarget';
import {
  getSearchResultBodySnippet,
  getSearchResultPreviewText,
} from '../search/searchResultPreview';
import {
  matchesEditedSearchText,
  useMessageSearch,
  useSearchRemovalRevision,
} from '../search/useMessageSearch';
import { useOpenSearchResult } from '../search/useOpenSearchResult';
import { useOpenDestination } from '../navigation/destinationContext';
import type { CommandPaletteMessageItem, OpenRecall } from './commandPaletteTypes';
import { snippetLeadStart } from './snippetLead';

/** How long typing has to pause before the server is asked. */
export const COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS = 250;

// Enough text around the first match to fill one line of a wide palette.
const SNIPPET_CHARS = 120;
// The part of a long message around its first match that loses its Markdown syntax.
const PLAIN_SOURCE_CHARS = 2000;
const PLAIN_TEXT_TYPES: readonly unknown[] = [MsgType.Text, MsgType.Notice, MsgType.Emote];

const collectQueryData = <T>(results: UseQueryResult<T>[]) => results.map((r) => r.data);

const getRootPreview = (room: Room | null | undefined, rootId: string, fallback?: string) => {
  const root = room?.getThread?.(rootId)?.rootEvent ?? room?.findEventById?.(rootId);
  return root?.isRedacted?.() ? '' : getVisibleThreadEventBodyPreviewText(root) || fallback || '';
};

/**
 * Start a few words or unspaced characters before a late match, so the row's ending ellipsis
 * does not hide it.
 */
const leadToFirstMatch = (snippet: string, highlights: string[]): string => {
  const first = findFirstHighlight(snippet, highlights);
  if (first < 0) return snippet;
  const start = snippetLeadStart(snippet, first);
  return start === 0 ? snippet : `…${snippet.slice(start)}`;
};

const getPlainSnippet = (
  event: IEventWithRoomId,
  content: IEventWithRoomId['content'],
  body: string,
  highlights: string[],
  t: TFunction
) => {
  const plain = PLAIN_TEXT_TYPES.includes(content?.msgtype)
    ? stripPreviewMarkdown(getSearchResultBodySnippet(body, highlights, PLAIN_SOURCE_CHARS))
        .replace(/\s+/g, ' ')
        .trim()
    : '';
  return leadToFirstMatch(
    getSearchResultBodySnippet(
      plain || getSearchResultPreviewText(event, highlights, t, content),
      highlights,
      SNIPPET_CHARS
    ),
    highlights
  );
};

export const isPaletteServerOnline = () => navigator.onLine !== false;

const subscribeBrowserConnectivity = (notify: () => void) => {
  window.addEventListener('online', notify);
  window.addEventListener('offline', notify);
  return () => {
    window.removeEventListener('online', notify);
    window.removeEventListener('offline', notify);
  };
};

export type CommandPaletteMessageStatus = 'idle' | 'loading' | 'error' | 'done' | 'offline';

/** The server's message search for the palette's text, with what the Messages section shows. */
export type CommandPaletteMessages = {
  status: CommandPaletteMessageStatus;
  /** A retained first page can be shown while a refetch replaces it. */
  refreshing?: boolean;
  /** The first page of hits for the current text, newest first; never an older text's hits. */
  items: (CommandPaletteMessageItem & { openRecall: OpenRecall })[];
  /** The user is in encrypted rooms, whose messages the server cannot search. */
  encryptedRooms: boolean;
  /** Opens the full message search page for `term`. */
  openSearchPage: (term: string) => void;
};

export type UseCommandPaletteMessages = (
  query: RecallQuery,
  enabled: boolean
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
export const useCommandPaletteMessages: UseCommandPaletteMessages = (query, enabled) => {
  const client = useMatrixClient();
  const userId = client.getUserId();
  const sessionId = useActiveSession()?.sessionId;
  const { t } = useTranslation();
  const openDestination = useOpenDestination();
  const open = useOpenSearchResult();
  const roomIds = useAtomValue(allRoomsAtom);
  const threadIndex = useAtomValue(crossRoomThreadIndexAtom);
  const term = query.text;
  const ignored = useIgnoredUsers();
  const online = useSyncExternalStore(subscribeBrowserConnectivity, isPaletteServerOnline);
  const settled = useSettledText(term, COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS);
  // While the text has not settled no query is observed, so an older one still in flight aborts.
  const search = useMessageSearch({
    term: enabled && online && settled === term ? term : undefined,
  });

  const refreshing = !!search.data && search.fetchStatus !== 'idle';
  let status: CommandPaletteMessageStatus = 'done';
  if (!enabled || !term) status = 'idle';
  else if (!online) status = 'offline';
  else if (settled !== term || search.isPending) status = 'loading';
  else if (search.isError && !refreshing) status = 'error';

  const page = status === 'done' ? search.data?.pages[0] : undefined;
  const pageRoomIds = useMemo(() => [...new Set(page?.groups.map((g) => g.roomId))], [page]);
  useLoadedRoomMembers(client, pageRoomIds);
  const summaryMaps = useThreadSummaryStateMaps(sessionId, pageRoomIds);

  const { syncHits, editFetches } = useMemo(() => {
    const seen = new Map<string, number>();
    const fetches: [string, string][] = [];
    if (!page) return { syncHits: [], editFetches: fetches };
    const hits = page.groups.flatMap(({ roomId, items: groupHits }) => {
      const room = client.getRoom(roomId);
      const summaries = summaryMaps.get(roomId) ?? getThreadSummaryStateSnapshot(sessionId, roomId);
      return groupHits.map(({ event, editedAway }) => {
        const target = getSearchResultOpenTarget(event);
        const { mainEventId: id } = target;
        const editKey = getCrossRoomThreadIndexKey(roomId, id);
        const isRoot = threadIndex.entries.has(editKey) || summaries.has(id);
        let sync = resolveSyncSearchHitThread(event, target, room, isRoot);
        let fetchIdx: number | undefined;
        if (sync.needsFetch) {
          const [rev] = getCrossRoomThreadRootsForEvent(threadIndex, roomId, id);
          if (rev) sync = { threadRootId: rev };
          else {
            fetchIdx = seen.get(editKey) ?? fetches.push([roomId, id]) - 1;
            seen.set(editKey, fetchIdx);
          }
        }
        return { roomId, room, event, target, sync, fetchIdx, editedAway };
      });
    });
    return { syncHits: hits, editFetches: fetches };
  }, [client, page, sessionId, summaryMaps, threadIndex]);

  const editData = useQueries({
    queries: editFetches.map(([roomId, eventId]) => ({
      // Older cached placements did not carry the sender needed to verify title edits.
      queryKey: ['search-edit-thread', 2, userId, roomId, eventId] as const,
      enabled: typeof client.fetchRoomEvent === 'function',
      staleTime: Infinity,
      retry: false,
      queryFn: () => fetchSearchHitThread(client, roomId, eventId, sessionId),
    })),
    combine: collectQueryData,
  });

  useSearchRemovalRevision(sessionId, pageRoomIds);
  const items = (() => {
    const highlights = page?.highlights ?? [];
    const hits = syncHits.flatMap(({ roomId, room, event, target, sync, fetchIdx, editedAway }) => {
      if (!room || !roomIds.includes(roomId) || ignored.includes(event.sender)) return [];
      const place = (fetchIdx === undefined ? undefined : editData[fetchIdx]) ?? sync;
      const { titleSender, threadRootId, threadTitle } = place;
      const hit = projectSearchHit(
        event,
        threadRootId ? { ...target, threadRootId, ...(threadTitle && { threadTitle }) } : target,
        room,
        sessionId,
        titleSender
      );
      if (!hit) return [];
      const authorize = () =>
        isPaletteServerOnline() &&
        recallRoomVisible(client, room) &&
        !client.isUserIgnored(event.sender) &&
        !hit.isRemoved();
      if (!authorize()) return [];
      return [{ ...hit, roomId, room, editedAway: !hit.strippedEdit && editedAway, authorize }];
    });
    const entryFor = (roomId: string, rootId: string) =>
      threadIndex.entries.get(getCrossRoomThreadIndexKey(roomId, rootId));
    const getSummary = searchThreadTitles(
      hits,
      sessionId,
      (roomId) => client.getRoom(roomId),
      (roomId, rootId) => [
        entryFor(roomId, rootId)?.threadRecord.presentation.summaryInfo,
        (summaryMaps.get(roomId) ?? getThreadSummaryStateSnapshot(sessionId, roomId)).get(rootId),
      ]
    );
    const candidates = new Map<string, CommandPaletteMessages['items'][number]>();
    for (const {
      roomId,
      room,
      event,
      target,
      content,
      editedAway,
      strippedEdit,
      withdrawal,
      authorize,
    } of hits) {
      const { mainEventId: id, threadRootId: rootId, threadTitle: isTitle } = target;
      const title = rootId ? getSummary(roomId, rootId)?.summaryText : undefined;
      const titleText = isTitle ? title : undefined;
      const body = typeof content.body === 'string' ? trimReplyFromBody(content.body) : '';
      if (
        (editedAway || strippedEdit || withdrawal) &&
        !matchesEditedSearchText(query, titleText ?? (editedAway ? '' : body))
      )
        continue;
      const rowId =
        isTitle && rootId
          ? recallTargetKey('title', roomId, rootId)
          : recallTargetKey('message', roomId, id);
      if (candidates.has(rowId)) continue;
      const tier = recallTextTier(query, titleText ?? body, !!isTitle);
      if (query.strict && !tier) continue;
      const anchors = findFirstHighlight(body, query.phrase) >= 0 ? query.phrase : highlights;
      const snippet = titleText ?? getPlainSnippet(event, content, body, anchors, t);
      candidates.set(rowId, {
        id: rowId,
        kind: 'message',
        recallRank: { key: rowId, start: 0, ts: event.origin_server_ts, tier, score: 0 },
        openRecall: (isCurrent) =>
          open(roomId, target, { authorize: () => (!isCurrent || isCurrent()) && authorize() }),
        senderName:
          getMemberDisplayName(room, event.sender) ??
          getMxIdLocalPart(event.sender) ??
          event.sender,
        roomName: room.name,
        threadName:
          rootId && !isTitle
            ? title ||
              (rootId === id
                ? ''
                : getRootPreview(room, rootId, entryFor(roomId, rootId)?.rootPreviewText))
            : undefined,
        snippet,
        highlights,
        timestamp: event.origin_server_ts,
      });
    }
    return [...candidates.values()];
  })();

  const encryptedRooms = useMemo(
    () => hasEncryptedRooms(roomIds.map((roomId) => client.getRoom(roomId))),
    [client, roomIds]
  );

  return {
    status,
    refreshing: status === 'done' && refreshing,
    items,
    encryptedRooms,
    openSearchPage: (searchTerm) =>
      openDestination({
        destination: 'page/search',
        searchEverywhere: searchTerm.trim(),
      }),
  };
};
