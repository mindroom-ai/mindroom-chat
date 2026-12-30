import { recallTargetKey } from '../search/recallSources';
import type { TFunction } from 'i18next';
import type { Room } from 'matrix-js-sdk';
import { useMemo, useSyncExternalStore } from 'react';
import type { RecentThreadItem } from '../event-store/threads/recentThreads';
import {
  getRecentThreadFallbackSummary,
  getResolvedRecentThreadRootId,
  resolveRecentThreadSummaryText,
  truncateRecentThreadSummaryText,
} from '../event-store/threads/recentThreadSummaryUtils';
import {
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} from '../event-store/threads/threadSummaryState';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { type CrossRoomThreadIndexEntry } from '../threads/cross-room/crossRoomThreadIndex';
import { threadTitleText } from '../threads/cross-room/threadText';
import { revealDirectionControls } from '../ui/directional';
import { withRecentVisits } from './commandPaletteRecentVisits';
import type { CommandPaletteThreadItem, Executable } from './commandPaletteTypes';

const RESOLVED_THREAD_BOOST = -40;

type CommandPaletteThreadRankEntry = {
  roomId: string;
  threadRootId: string;
  lastActivityTs: number;
  isUnread: boolean;
  isResolved: boolean;
};

export const rankCommandPaletteThreads = <T extends CommandPaletteThreadRankEntry>(
  entries: readonly T[],
  selectedRoomId?: string,
  selectedThreadId?: string
): Array<{ entry: T; sortRank: number; boost: number }> =>
  [...entries]
    .sort(
      (a, b) => Number(a.isResolved) - Number(b.isResolved) || b.lastActivityTs - a.lastActivityTs
    )
    .map((entry, index, sorted) => {
      const isOpen = entry.roomId === selectedRoomId && entry.threadRootId === selectedThreadId;
      return {
        entry,
        // The thread already open goes last, like the room already open.
        sortRank: isOpen ? 0 : sorted.length - index,
        boost:
          (!isOpen && entry.isUnread ? 10 : 0) + (entry.isResolved ? RESOLVED_THREAD_BOOST : 0),
      };
    });

type CommandPaletteThreadOptions = {
  index: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
  visits: readonly RecentThreadItem[];
  getRoom: (roomId: string) => Room | undefined;
  isVisible: (roomId: string) => boolean;
  onOpenThread: (roomId: string, threadId: string) => void;
  onOpenRecentThread: (roomId: string, threadId: string) => void;
  selectedRoomId?: string;
  selectedThreadId?: string;
  t: TFunction;
};

/** Read published titles even when their visits are not rendered. The dialog owns this watch. */
export function useCommandPaletteRecentThreadTitles(items: Executable<CommandPaletteThreadItem>[]) {
  const sessionId = useActiveSession()?.sessionId;
  const { subscribe, getSnapshot } = useMemo(() => {
    const visits = sessionId
      ? items.flatMap((item, index) =>
          item.isFallbackSummary && item.recentVisitRank !== undefined ? [{ item, index }] : []
        )
      : [];
    const roomIds = [...new Set(visits.map(({ item }) => item.roomId))];
    let snapshot = items;
    return {
      subscribe: (listener: () => void) => {
        const stops = roomIds.map((roomId) =>
          subscribeToThreadSummaryState(sessionId, roomId, listener)
        );
        return () => stops.forEach((stop) => stop());
      },
      getSnapshot: () => {
        let next = snapshot;
        for (const { item, index } of visits) {
          const info = getThreadSummaryStateSnapshot(sessionId, item.roomId).get(item.threadId);
          const title = info?.summaryText;
          const summaryText = title ? truncateRecentThreadSummaryText(title) : item.summaryText;
          const titleInfo = title ? info : item.titleInfo;
          if (
            snapshot[index]?.summaryText === summaryText &&
            snapshot[index]?.titleInfo === titleInfo
          )
            continue;
          // Leave ranking and the search index alone when an unrelated title changes.
          if (next === snapshot) next = [...snapshot];
          next[index] = title
            ? { ...item, summaryText, titleInfo, isFallbackSummary: false }
            : item;
        }
        snapshot = next;
        return snapshot;
      },
    };
  }, [items, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

/** History is independent of the index and may include threads not loaded on this device. */
export function buildCommandPaletteThreadItems({
  index,
  visits,
  getRoom,
  isVisible,
  onOpenThread,
  onOpenRecentThread,
  selectedRoomId,
  selectedThreadId,
  t,
}: CommandPaletteThreadOptions): Executable<CommandPaletteThreadItem>[] {
  const threadItemId = (roomId: string, threadId: string) =>
    recallTargetKey('title', roomId, threadId);
  const visible = Array.from(index.values()).filter(({ roomId }) => isVisible(roomId));
  const items = new Map<string, Executable<CommandPaletteThreadItem>>();
  for (const { entry, sortRank, boost } of rankCommandPaletteThreads(
    visible,
    selectedRoomId,
    selectedThreadId
  )) {
    const id = threadItemId(entry.roomId, entry.threadRootId);
    const titleInfo = entry.threadRecord.presentation.summaryInfo;
    items.set(id, {
      id,
      kind: 'thread',
      roomId: entry.roomId,
      threadId: entry.threadRootId,
      summaryText: titleInfo?.summaryText ?? threadTitleText(entry, t),
      untitledSummaryText: threadTitleText(entry, t, { untitled: true }),
      titleInfo,
      isFallbackSummary: !entry.summaryText,
      roomName: entry.roomName,
      tags: entry.tags,
      isResolved: entry.isResolved,
      sortRank,
      boost,
      onSelect: () => onOpenThread(entry.roomId, entry.threadRootId),
    });
  }
  const visitIds = new Set<string>();
  for (const visit of visits) {
    const { roomId } = visit;
    if (!isVisible(roomId)) continue;
    const room = getRoom(roomId);
    if (!room || room.getMyMembership() !== 'join') continue;
    const threadId = getResolvedRecentThreadRootId(room, visit.threadId);
    const id = threadItemId(roomId, threadId);
    if (visitIds.has(id)) continue;
    visitIds.add(id);
    const indexed = items.get(id);
    // Read loaded roots when available, but never fetch or persist plaintext just to show history.
    const title =
      indexed && !indexed.isFallbackSummary
        ? indexed.summaryText
        : revealDirectionControls(
            resolveRecentThreadSummaryText({
              room,
              threadRootId: threadId,
              rootEvent: room.getThread(threadId)?.rootEvent ?? room.findEventById(threadId),
              fallbackSummaryText: visit.summaryText,
            }) ?? ''
          );
    const untitledSummaryText =
      indexed?.untitledSummaryText ??
      getRecentThreadFallbackSummary(room, revealDirectionControls(room.name), t);
    items.set(id, {
      ...indexed,
      id,
      kind: 'thread',
      roomId,
      threadId,
      summaryText: title || (indexed?.summaryText ?? untitledSummaryText),
      untitledSummaryText,
      isFallbackSummary: !title,
      roomName: indexed?.roomName ?? room.name,
      fromRecentVisit: true,
      onSelect: () => onOpenRecentThread(roomId, threadId),
    });
  }
  const openId =
    selectedRoomId && selectedThreadId ? threadItemId(selectedRoomId, selectedThreadId) : undefined;
  return withRecentVisits([...items.values()], [...visitIds], openId);
}
