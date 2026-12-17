import type { MatrixClient } from 'matrix-js-sdk';
import { isAllThreadsEventRemoved } from '../event-store/cache/eventRepository';
import { hasCompactThreadActivity } from '../event-store/threads/compactThreadRootData';
import { getThreadRootCandidate } from '../event-store/threads/threadUtils';
import { isJoinedRoom } from '../navigation/routeVisibility';
import {
  threadListOrderAt,
  type ThreadListEntry,
  type ThreadListOrder,
} from '../navigation/threadListOrder';
import type { useRoomNavigate } from '../navigation/useRoomNavigate';
import type { ThreadStep } from '../threads/ThreadBannerChrome';
import { getCrossRoomThreadIndexKey } from '../threads/cross-room/crossRoomThreadIndexKey';

export const threadListNeighbor = (
  mx: MatrixClient,
  sessionId: string,
  order: ThreadListOrder,
  index: number,
  direction: -1 | 1
): ThreadListEntry | undefined => {
  for (let i = index + direction; i >= 0 && i < order.length; i += direction) {
    const entry = order[i]!;
    const { roomId, threadId } = entry;
    const room = mx.getRoom(roomId);
    if (!room || !isJoinedRoom(room)) continue;
    const thread = room.getThread(threadId);
    const root = getThreadRootCandidate(room, threadId, thread);
    // A redacted root may still have a discussion; an unloaded root is not a deletion.
    const canOpen = root?.isRedacted()
      ? thread && hasCompactThreadActivity(thread, root)
      : !isAllThreadsEventRemoved(sessionId, roomId, threadId);
    if (canOpen) return entry;
  }
  return undefined;
};

export const getThreadListStep = (
  mx: MatrixClient,
  sessionId: string,
  locationState: unknown,
  roomId: string,
  threadId: string | undefined,
  navigateRoomThread: ReturnType<typeof useRoomNavigate>['navigateRoomThread'],
  hasPluginPanel: boolean
): ThreadStep | undefined => {
  const order = threadListOrderAt(mx, locationState);
  if (!order) return undefined;
  const index = order.findIndex((entry) => entry.roomId === roomId && entry.threadId === threadId);
  if (index < 0) return undefined;

  return (direction) => {
    const next = threadListNeighbor(mx, sessionId, order, index, direction);
    // A room change can unmount its plugin panel, even while folded. Do not skip that step.
    if (!next || (hasPluginPanel && next.roomId !== roomId)) return false;
    navigateRoomThread(next.roomId, next.threadId, undefined, {
      replace: true,
      listOrder: order,
      overviewCard: getCrossRoomThreadIndexKey(next.roomId, next.threadId),
    });
    return true;
  };
};
