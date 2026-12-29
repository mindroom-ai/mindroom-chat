import { recallRoomVisible, recallTargetKey } from '../search/recallSources';
import { type RecallQuery } from '../search/recallIndex';
import { useEffect, useMemo, useState } from 'react';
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
  getSearchResultOpenTarget,
  projectSearchHit,
  searchOriginals,
  type SearchHitAuthorization,
  type SearchObservation,
  resolveSyncSearchHitThread,
} from '../search/searchResultOpenTarget';
import {
  getSearchResultBodySnippet,
  getSearchResultPreviewText,
} from '../search/searchResultPreview';
import {
  matchRankedSearchHits,
  useMessageSearch,
  useSearchRemovalRevision,
} from '../search/useMessageSearch';
import { useOpenSearchResult } from '../search/useOpenSearchResult';
import { useSearchOriginalQueries } from '../search/useSearchOriginalQueries';
import { useOpenDestination } from '../navigation/destinationContext';
import type { CommandPaletteMessageItem } from './commandPaletteTypes';
import { snippetLeadStart } from './snippetLead';

/** How long typing has to pause before the server is asked. */
export const COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS = 250;

// Enough text around the first match to fill one line of a wide palette.
const SNIPPET_CHARS = 120;
// The part of a long message around its first match that loses its Markdown syntax.
const PLAIN_SOURCE_CHARS = 2000;
const PLAIN_TEXT_TYPES: readonly unknown[] = [MsgType.Text, MsgType.Notice, MsgType.Emote];

const EMPTY_TITLES = new Map<string, string>();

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

export type CommandPaletteMessageStatus = 'idle' | 'loading' | 'error' | 'done';

/** The server's message search for the palette's text, with what the Messages section shows. */
export type CommandPaletteMessages = {
  status: CommandPaletteMessageStatus;
  /** The first page of hits for the current text, newest first; never an older text's hits. */
  items: (CommandPaletteMessageItem & { onSelect: () => void })[];
  /** The user is in encrypted rooms, whose messages the server cannot search. */
  encryptedRooms: boolean;
  /** Resolved titles for roots named by server hits, even if the old text alone matched. */
  titles?: ReadonlyMap<string, string>;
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
  const sessionId = useActiveSession()?.sessionId;
  const { t } = useTranslation();
  const openDestination = useOpenDestination();
  const open = useOpenSearchResult();
  const roomIds = useAtomValue(allRoomsAtom);
  const threadIndex = useAtomValue(crossRoomThreadIndexAtom);
  const term = query.text;
  const ignored = useIgnoredUsers();
  const settled = useSettledText(term, COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS);
  // While the text has not settled no query is observed, so an older one still in flight aborts.
  const search = useMessageSearch({
    term: enabled && settled === term ? term : undefined,
  });

  let status: CommandPaletteMessageStatus = 'done';
  if (!term) status = 'idle';
  else if (settled !== term || search.isPending) status = 'loading';
  else if (search.isError) status = 'error';

  const page = status === 'done' ? search.data?.pages[0] : undefined;
  const pageRoomIds = useMemo(() => [...new Set(page?.groups.map((g) => g.roomId))], [page]);
  useLoadedRoomMembers(client, pageRoomIds);
  const summaryMaps = useThreadSummaryStateMaps(sessionId, pageRoomIds);

  useSearchRemovalRevision(sessionId, pageRoomIds);
  const { syncHits, editFetches } = (() => {
    const seen = new Map<string, number>();
    const fetches: [string, string][] = [];
    if (!page) return { syncHits: [], editFetches: fetches };
    const originalFor = searchOriginals(page.groups.flatMap(({ items }) => items));
    const visible = (room: Room | null, roomId: string, event: IEventWithRoomId) =>
      room &&
      roomIds.includes(roomId) &&
      !ignored.includes(event.sender) &&
      recallRoomVisible(client, room);
    const hits = page.groups.flatMap(({ roomId, items: groupHits }) => {
      const room = client.getRoom(roomId);
      const summaries = summaryMaps.get(roomId) ?? getThreadSummaryStateSnapshot(sessionId, roomId);
      return groupHits.flatMap(({ event }) => {
        if (!room || !visible(room, roomId, event)) return [];
        const target = getSearchResultOpenTarget(event);
        const { mainEventId: id } = target;
        const editKey = getCrossRoomThreadIndexKey(roomId, id);
        const isRoot = threadIndex.entries.has(editKey) || summaries.has(id);
        const original = originalFor(roomId, id);
        let sync = resolveSyncSearchHitThread(event, target, room, isRoot, original);
        let fetchIdx: number | undefined;
        if (sync.needsFetch) {
          const [rev] = getCrossRoomThreadRootsForEvent(threadIndex, roomId, id);
          const indexedTitle = rev && summaries.get(rev)?.eventId === id;
          if (rev && !indexedTitle) sync = { threadRootId: rev };
          else {
            fetchIdx = seen.get(editKey) ?? fetches.push([roomId, id]) - 1;
            seen.set(editKey, fetchIdx);
            if (rev) sync = { threadRootId: rev, threadTitle: true };
          }
        }
        return [{ roomId, room, event, sync, fetchIdx, original }];
      });
    });
    return { syncHits: hits, editFetches: fetches };
  })();

  const { originals: editData } = useSearchOriginalQueries(editFetches, true);

  const { items, titles } = (() => {
    const highlights = page?.highlights ?? [];
    const entryFor = (roomId: string, rootId: string) =>
      threadIndex.entries.get(getCrossRoomThreadIndexKey(roomId, rootId));
    const project = (observed?: SearchObservation) => [
      syncHits.flatMap(({ roomId, room, event, sync, fetchIdx, original }) => {
        const target = getSearchResultOpenTarget(event);
        const fetched =
          observed && observed.roomId === roomId && observed.id === target.mainEventId
            ? observed.original
            : fetchIdx === undefined
              ? undefined
              : editData[fetchIdx];
        const evidence = original === false ? false : (fetched ?? original);
        const placement = resolveSyncSearchHitThread(
          event,
          target,
          room,
          sync.threadRootId === target.mainEventId,
          evidence
        );
        const hit = projectSearchHit(
          event,
          room,
          sessionId,
          placement.needsFetch ? sync : placement,
          evidence
        );
        return hit ? [{ ...hit, roomId, room }] : [];
      }),
    ];
    const { matches, hits, getSummary } = matchRankedSearchHits(
      project,
      query,
      'palette',
      sessionId,
      (roomId) => client.getRoom(roomId),
      (roomId, rootId) => [entryFor(roomId, rootId)?.threadRecord.presentation.summaryInfo]
    );
    const candidates = new Map<string, CommandPaletteMessages['items'][number]>();
    const titles = new Map<string, string>();
    for (const { roomId, event, target } of hits) {
      const rootId = target.threadRootId;
      if (!rootId || (!target.threadTitle && rootId !== event.event_id)) continue;
      const title = getSummary(roomId, rootId)?.summaryText;
      if (title) titles.set(recallTargetKey('title', roomId, rootId), title);
    }
    for (const { hit, title, tier, authorize: hitCurrent } of matches.flat()) {
      const { roomId, room, event, target, content } = hit;
      const { mainEventId: id, threadRootId: rootId, threadTitle: isTitle } = target;
      const rowId =
        isTitle && rootId
          ? recallTargetKey('title', roomId, rootId)
          : recallTargetKey('message', roomId, id);
      if (candidates.has(rowId)) continue;
      const body = typeof content.body === 'string' ? trimReplyFromBody(content.body) : '';
      const anchors = findFirstHighlight(body, query.phrase) >= 0 ? query.phrase : highlights;
      const snippet = title?.summaryText ?? getPlainSnippet(event, content, body, anchors, t);
      const authorize: SearchHitAuthorization = (resolved) =>
        recallRoomVisible(client, room) &&
        !client.isUserIgnored(event.sender) &&
        hitCurrent(resolved);
      candidates.set(rowId, {
        id: rowId,
        kind: 'message',
        recallRank: { key: rowId, start: 0, ts: event.origin_server_ts, tier, score: 0 },
        onSelect: () => void open(roomId, target, { authorize }),
        senderName:
          getMemberDisplayName(room, event.sender) ??
          getMxIdLocalPart(event.sender) ??
          event.sender,
        roomName: room.name,
        threadName:
          rootId && !isTitle
            ? getSummary(roomId, rootId)?.summaryText ||
              (rootId === id
                ? ''
                : getRootPreview(room, rootId, entryFor(roomId, rootId)?.rootPreviewText))
            : undefined,
        snippet,
        highlights,
        timestamp: event.origin_server_ts,
      });
    }
    return { items: [...candidates.values()], titles: titles.size ? titles : EMPTY_TITLES };
  })();

  const encryptedRooms = useMemo(
    () => hasEncryptedRooms(roomIds.map((roomId) => client.getRoom(roomId))),
    [client, roomIds]
  );

  return {
    status,
    items,
    titles,
    encryptedRooms,
    openSearchPage: (searchTerm) =>
      openDestination({
        destination: 'page/search',
        searchEverywhere: searchTerm.trim(),
      }),
  };
};
