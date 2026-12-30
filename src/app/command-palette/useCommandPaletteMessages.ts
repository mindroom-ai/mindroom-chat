import { recallRoomVisible, recallTargetKey } from '../search/recallSources';
import type { RecallQuery } from '../search/recallIndex';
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
import {
  getThreadRootCandidate,
  getVisibleThreadEventBodyPreviewText,
} from '../event-store/threads/threadUtils';
import { hasRedactedThreadDiscussion } from '../event-store/threads/compactThreadRootData';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
  getCrossRoomThreadRootsForEvent,
} from '../threads/cross-room/crossRoomThreadIndex';
import { findFirstHighlight } from '../search/highlightRegex';
import {
  canUseSearchTitle,
  getSearchResultOpenTarget,
  searchSources,
  type SearchOriginals,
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
  useSearchProjectionRevision,
} from '../search/useMessageSearch';
import { useOpenSearchResult, useSearchSelection } from '../search/useOpenSearchResult';
import { useSearchOriginalQueries } from '../search/useSearchOriginalQueries';
import { useOpenDestination } from '../navigation/destinationContext';
import type { CommandPaletteMessageItem, CommandPaletteThreadItem } from './commandPaletteTypes';
import { snippetLeadStart } from './snippetLead';

/** How long typing has to pause before the server is asked. */
export const COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS = 250;

// Enough text around the first match to fill one line of a wide palette.
const SNIPPET_CHARS = 120;
// The part of a long message around its first match that loses its Markdown syntax.
const PLAIN_SOURCE_CHARS = 2000;
const PLAIN_TEXT_TYPES: readonly unknown[] = [MsgType.Text, MsgType.Notice, MsgType.Emote];

type ServerTitle = ThreadSummaryInfo & { openTitle?: () => Promise<boolean> };
const EMPTY_TITLES = new Map<string, ServerTitle>();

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
  titles?: ReadonlyMap<string, ServerTitle>;
  /** Per-notice display evidence, including edits that withdrew a title. */
  titleRevisions?: ReadonlyMap<string, readonly ThreadSummaryInfo[]>;
  /** Whether this canonical root and optional title revision are still available. */
  canUseTitle?: (key: string, info?: ThreadSummaryInfo) => boolean;
  /** Retain an existing quick action without its unavailable title or root preview. */
  canKeepUntitledThread?: (
    row: Pick<CommandPaletteThreadItem, 'roomId' | 'threadId' | 'fromRecentVisit'>
  ) => boolean;
  /** The validity stamp for paint-only rows from a previous projection. */
  readPaintRevision?: () => string;
  /** Opens the full message search page for `term`. */
  openSearchPage: (term: string) => void;
};

export type UseCommandPaletteMessages = (
  query: RecallQuery,
  enabled: boolean,
  paint?: { localRoomIds: readonly string[]; pending: boolean }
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
export const useCommandPaletteMessages: UseCommandPaletteMessages = (query, enabled, paint) => {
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
  const pageRoomIds = useMemo(
    () => [...new Set(page?.items.map(({ event }) => event.room_id))],
    [page]
  );
  useLoadedRoomMembers(client, pageRoomIds);
  const summaryMaps = useThreadSummaryStateMaps(sessionId, pageRoomIds);

  const removalRoomIds = useMemo(
    () => [...new Set([...pageRoomIds, ...(paint?.localRoomIds ?? [])])],
    [pageRoomIds, paint?.localRoomIds]
  );
  const { readPaintRevision } = useSearchProjectionRevision(
    client,
    sessionId,
    pageRoomIds,
    removalRoomIds,
    paint?.pending
  );
  const source =
    page?.items.filter(({ event }) => {
      const room = client.getRoom(event.room_id);
      return (
        room &&
        roomIds.includes(event.room_id) &&
        recallRoomVisible(client, room) &&
        !ignored.includes(event.sender)
      );
    }) ?? [];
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
  const { original } = searchSources(source);
  const refs = searchEditOriginalRefs(
    source,
    (event, id) =>
      original(event.room_id, id) === undefined &&
      !!place(event, client.getRoom(event.room_id)).needsFetch
  );
  const { originals, readOriginal } = useSearchOriginalQueries(refs, true);
  const entryFor = (roomId: string, rootId: string) =>
    threadIndex.entries.get(getCrossRoomThreadIndexKey(roomId, rootId));
  const project = (evidence: SearchOriginals = originals) =>
    projectSearchPages(
      page ? [{ ...page, items: source }] : [],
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
  const select = useSearchSelection(visit, (roomId, eventId, mainId, original) => {
    const hit = project(withSearchOriginal(originals, roomId, mainId, original)).openHit(
      roomId,
      eventId
    );
    if (hit?.room && recallRoomVisible(client, hit.room) && !client.isUserIgnored(hit.event.sender))
      return hit.target;
    return undefined;
  });

  const { items, titles, titleRevisions } = (() => {
    const highlights = page?.highlights ?? [];
    const { matches, hits, getSummary, getTitleEvidence } = project();
    const candidates = new Map<string, CommandPaletteMessages['items'][number]>();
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
      const breadcrumbTitle = rootId && !isTitle ? getSummary(roomId, rootId) : undefined;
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
            ? breadcrumbTitle?.summaryText ||
              (rootId === id
                ? ''
                : getRootPreview(
                    room,
                    rootId,
                    entryFor(roomId, rootId)?.threadRecord.presentation.rootPreviewText
                  ))
            : undefined,
        ...(rootId &&
          !isTitle && {
            threadTitleKey: recallTargetKey('title', roomId, rootId),
            titleInfo: breadcrumbTitle,
          }),
        snippet,
        highlights,
        timestamp: event.origin_server_ts,
      });
    }
    const titles = new Map<string, ServerTitle>();
    const titleRevisions = new Map<string, readonly ThreadSummaryInfo[]>();
    for (const hit of hits) {
      const { room, event, target } = hit;
      const { threadRootId: rootId, mainEventId, threadTitle } = target;
      if (!room || !rootId) continue;
      const roomId = event.room_id;
      const id = recallTargetKey('title', roomId, rootId);
      const evidence = getTitleEvidence(roomId, rootId);
      if (evidence?.revisions.length) titleRevisions.set(id, evidence.revisions);
      if ((!threadTitle && rootId !== mainEventId) || titles.has(id)) continue;
      const title = evidence?.title;
      if (!title?.summaryText) continue;
      titles.set(id, {
        ...title,
        openTitle: () =>
          open(
            roomId,
            { mainEventId: title.eventId ?? rootId, threadRootId: rootId, threadTitle: true },
            {
              authorize: () => {
                if (
                  !recallRoomVisible(client, room) ||
                  client.isUserIgnored(event.sender) ||
                  !hit.authorize(title)
                )
                  return false;
                const current = project().getSummary(roomId, rootId);
                return (
                  current?.summaryText === title.summaryText &&
                  current?.eventId === title.eventId &&
                  current?.replacingEventId === title.replacingEventId &&
                  current?.eventTs === title.eventTs
                );
              },
            }
          ),
      });
    }
    return {
      items: [...candidates.values()],
      titles: titles.size ? titles : EMPTY_TITLES,
      titleRevisions,
    };
  })();

  const encryptedRooms = useMemo(
    () => hasEncryptedRooms(roomIds.map((roomId) => client.getRoom(roomId))),
    [client, roomIds]
  );

  return {
    status,
    items,
    titles,
    titleRevisions,
    readPaintRevision,
    canUseTitle: (key, info) => {
      if (!key.startsWith('["title",')) return true;
      const [, roomId, rootId] = JSON.parse(key) as ['title', string, string];
      return canUseSearchTitle(client.getRoom(roomId), sessionId, roomId, rootId, info);
    },
    canKeepUntitledThread: ({ roomId, threadId, fromRecentVisit }) => {
      const room = client.getRoom(roomId);
      if (!room) return false;
      const thread = room.getThread(threadId);
      const root = getThreadRootCandidate(room, threadId, thread);
      return root ? hasRedactedThreadDiscussion(thread, root) : fromRecentVisit === true;
    },
    encryptedRooms,
    openSearchPage: (searchTerm) =>
      openDestination({
        destination: 'page/search',
        searchEverywhere: searchTerm.trim(),
      }),
  };
};
