import type { TFunction } from 'i18next';
import type { Room } from 'matrix-js-sdk';
import type { RecentThreadItem } from '../event-store/threads/recentThreads';
import {
  getRecentThreadFallbackSummary,
  getResolvedRecentThreadRootId,
  resolveRecentThreadSummaryText,
} from '../event-store/threads/recentThreadSummaryUtils';
import {
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../threads/cross-room/crossRoomThreadIndex';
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
  const threadItemId = (key: string) => `thread:${key}`;
  const visible = Array.from(index.values()).filter(({ roomId }) => isVisible(roomId));
  const items = new Map<string, Executable<CommandPaletteThreadItem>>();
  for (const { entry, sortRank, boost } of rankCommandPaletteThreads(
    visible,
    selectedRoomId,
    selectedThreadId
  )) {
    const id = threadItemId(entry.key);
    items.set(id, {
      id,
      kind: 'thread',
      roomId: entry.roomId,
      threadId: entry.threadRootId,
      summaryText: threadTitleText(entry, t),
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
    const id = threadItemId(getCrossRoomThreadIndexKey(roomId, threadId));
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
    items.set(id, {
      ...indexed,
      id,
      kind: 'thread',
      roomId,
      threadId,
      summaryText:
        title || (indexed?.summaryText ?? getRecentThreadFallbackSummary(room, room.name, t)),
      isFallbackSummary: !title,
      roomName: indexed?.roomName ?? room.name,
      onSelect: () => onOpenRecentThread(roomId, threadId),
    });
  }
  const openId =
    selectedRoomId && selectedThreadId
      ? threadItemId(getCrossRoomThreadIndexKey(selectedRoomId, selectedThreadId))
      : undefined;
  return withRecentVisits([...items.values()], [...visitIds], openId);
}
