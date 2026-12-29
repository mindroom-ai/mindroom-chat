import { recallRoomVisible, recallTargetKey } from '../search/recallSources';
import { type RecallQuery } from '../search/recallIndex';
import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { type IEventWithRoomId, MsgType, type Room } from 'matrix-js-sdk';
import { useIgnoredUsers } from '../matrix/hooks/useIgnoredUsers';
import type { TFunction } from 'i18next';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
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
  searchOriginals,
  searchEditOriginalRefs,
  withSearchOriginal,
  type SearchHitOriginal,
  resolveSyncSearchHitThread,
} from '../search/searchResultOpenTarget';
import {
  getSearchResultBodySnippet,
  getSearchResultPreviewText,
} from '../search/searchResultPreview';
import {
  projectSearchPages,
  useMessageSearch,
  useSearchRemovalRevision,
} from '../search/useMessageSearch';
import { useOpenSearchResult, useSearchSelection } from '../search/useOpenSearchResult';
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

const EMPTY_TITLES = new Map<string, ThreadSummaryInfo>();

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
  items: (CommandPaletteMessageItem & {
    onSelect: () => void;
    openRecall?: () => Promise<boolean>;
  })[];
  /** The user is in encrypted rooms, whose messages the server cannot search. */
  encryptedRooms: boolean;
  /** Resolved titles for roots named by server hits, even if the old text alone matched. */
  titles?: ReadonlyMap<string, ThreadSummaryInfo>;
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
  const groups = (page?.groups ?? []).flatMap((group) => {
    const room = client.getRoom(group.roomId);
    if (!room || !roomIds.includes(group.roomId) || !recallRoomVisible(client, room)) return [];
    return [
      { ...group, items: group.items.filter(({ event }) => !ignored.includes(event.sender)) },
    ];
  });
  const place = (event: IEventWithRoomId, room: Room | null, original?: SearchHitOriginal) => {
    const target = getSearchResultOpenTarget(event);
    const { room_id: roomId } = event;
    const id = target.mainEventId;
    const summaries = summaryMaps.get(roomId) ?? getThreadSummaryStateSnapshot(sessionId, roomId);
    const isRoot =
      threadIndex.entries.has(getCrossRoomThreadIndexKey(roomId, id)) || summaries.has(id);
    const sync = resolveSyncSearchHitThread(event, target, room, isRoot, original);
    if (!sync.needsFetch) return sync;
    const [root] = getCrossRoomThreadRootsForEvent(threadIndex, roomId, id);
    if (!root) return sync;
    return summaries.get(root)?.eventId === id
      ? { threadRootId: root, threadTitle: true as const, needsFetch: true as const }
      : { threadRootId: root };
  };
  const source = groups.flatMap(({ items }) => items);
  const originalFor = searchOriginals(source);
  const refs = searchEditOriginalRefs(
    source,
    (event, id) =>
      originalFor(event.room_id, id) === undefined &&
      !!place(event, client.getRoom(event.room_id)).needsFetch
  );
  const { originals, readOriginal } = useSearchOriginalQueries(refs, true);
  const entryFor = (roomId: string, rootId: string) =>
    threadIndex.entries.get(getCrossRoomThreadIndexKey(roomId, rootId));
  const project = (evidence: ReadonlyMap<string, SearchHitOriginal> = originals) =>
    projectSearchPages(
      page ? [{ ...page, groups }] : [],
      query,
      (id) => client.getRoom(id),
      sessionId,
      {
        originals: evidence,
        surface: 'palette',
        place,
        localTitle: (roomId, rootId) =>
          entryFor(roomId, rootId)?.threadRecord.presentation.summaryInfo,
      }
    );
  const visit = useMemo(
    () => ({ client, sessionId, enabled, term, strict: query.strict }),
    [client, sessionId, enabled, term, query.strict]
  );
  const select = useSearchSelection(
    visit,
    (roomId, eventId, mainId, original) =>
      project(withSearchOriginal(originals, roomId, mainId, original)).matches[0]?.find(
        ({ hit }) =>
          hit.event.room_id === roomId &&
          hit.event.event_id === eventId &&
          hit.room &&
          recallRoomVisible(client, hit.room) &&
          !client.isUserIgnored(hit.event.sender)
      )?.hit.target
  );

  const { items, titles } = (() => {
    const highlights = page?.highlights ?? [];
    const { matches, hits, getSummary } = project();
    const candidates = new Map<string, CommandPaletteMessages['items'][number]>();
    const titles = new Map<string, ThreadSummaryInfo>();
    for (const {
      event: { room_id: roomId },
      target,
    } of hits) {
      const rootId = target.threadRootId;
      if (!rootId || (!target.threadTitle && rootId !== target.mainEventId)) continue;
      const title = getSummary(roomId, rootId);
      if (title?.summaryText) titles.set(recallTargetKey('title', roomId, rootId), title);
    }
    for (const { hit, title, tier } of matches[0] ?? []) {
      const { room, event, target, content } = hit;
      if (!room) continue;
      const roomId = event.room_id;
      const { mainEventId: id, threadRootId: rootId, threadTitle: isTitle } = target;
      const rowId =
        isTitle && rootId
          ? recallTargetKey('title', roomId, rootId)
          : recallTargetKey('message', roomId, id);
      if (candidates.has(rowId)) continue;
      const body = typeof content.body === 'string' ? trimReplyFromBody(content.body) : '';
      const anchors = findFirstHighlight(body, query.phrase) >= 0 ? query.phrase : highlights;
      const snippet = title?.summaryText ?? getPlainSnippet(event, content, body, anchors, t);
      const pendingEdit = id !== event.event_id && !rootId;
      const openHit = () =>
        open(
          roomId,
          target,
          pendingEdit
            ? {
                readOriginal,
                resolveTarget: (original) => select(roomId, event.event_id, id, original),
              }
            : {
                authorize: () =>
                  recallRoomVisible(client, room) &&
                  !client.isUserIgnored(event.sender) &&
                  hit.authorize(title),
              }
        );
      candidates.set(rowId, {
        id: rowId,
        kind: 'message',
        recallRank: { key: rowId, start: 0, ts: event.origin_server_ts, tier, score: 0 },
        onSelect: () => void openHit(),
        ...(pendingEdit && { openRecall: openHit }),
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
