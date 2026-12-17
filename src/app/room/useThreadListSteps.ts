import type { MatrixClient } from 'matrix-js-sdk';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  getAllThreadsRevision,
  isAllThreadsEventRemoved,
  subscribeAllThreadsInvalidation,
} from '../event-store/cache/eventRepository';
import { getThreadRootCandidate } from '../event-store/threads/threadUtils';
import { isJoinedRoom } from '../navigation/routeVisibility';
import {
  threadListOrderAt,
  type ThreadListEntry,
  type ThreadListOrder,
} from '../navigation/threadListOrder';
import type { useRoomNavigate } from '../navigation/useRoomNavigate';
import type { ThreadStepActions } from '../threads/ThreadBannerChrome';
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
    if (!room || !isJoinedRoom(room) || isAllThreadsEventRemoved(sessionId, roomId, threadId))
      continue;
    // An absent root may just be outside the loaded timelines. Only skip known removals.
    if (!getThreadRootCandidate(room, threadId)?.isRedacted()) return entry;
  }
  return undefined;
};

export const useThreadListSteps = (
  mx: MatrixClient,
  sessionId: string,
  locationState: unknown,
  roomId: string,
  threadId: string | undefined,
  navigateRoomThread: ReturnType<typeof useRoomNavigate>['navigateRoomThread']
): ThreadStepActions | undefined => {
  const order = threadListOrderAt(mx, locationState);
  const roomIds = useMemo(() => new Set(order?.map((entry) => entry.roomId)), [order]);
  const subscribe = useCallback(
    (notify: () => void) =>
      roomIds.size ? subscribeAllThreadsInvalidation(sessionId, notify) : () => {},
    [roomIds, sessionId]
  );
  // A removal in another room may turn either step into an edge without a room render.
  useSyncExternalStore(subscribe, () => order && getAllThreadsRevision(sessionId, roomIds));

  if (!order) return undefined;
  const index = order.findIndex((entry) => entry.roomId === roomId && entry.threadId === threadId);
  if (index < 0) return undefined;

  const neighbor = (direction: -1 | 1) =>
    threadListNeighbor(mx, sessionId, order, index, direction);
  const step = (direction: -1 | 1) => {
    if (!neighbor(direction)) return undefined;
    return () => {
      const next = neighbor(direction);
      if (!next) return false;
      navigateRoomThread(next.roomId, next.threadId, undefined, {
        replace: true,
        listOrder: order,
        overviewCard: getCrossRoomThreadIndexKey(next.roomId, next.threadId),
      });
      return true;
    };
  };
  return { previous: step(-1), next: step(1) };
};
