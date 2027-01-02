import { useEffect, useMemo, useReducer } from 'react';
import { Direction, type MatrixEvent, type Thread } from 'matrix-js-sdk';
import { observeActiveThreadSyncGaps } from '../threads/open/activeThreadSyncGaps';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import { useThreadRenderState } from './useThreadRenderState';

export type UseThreadTimelineStateOptions = Omit<
  Parameters<typeof useThreadRenderState>[0],
  'thread' | 'roomTimelineSet' | 'threadTimelineSet'
> & {
  onSyncGapRecovered?: (thread: Thread) => void;
};

export const useThreadTimelineState = ({
  room,
  threadId,
  onSyncGapRecovered,
  threadInitialCacheHydrated,
  threadInitialSdkLoaded,
  threadFirstPaintHeld,
  decryptOpenKey,
  timelineRevision,
  detachedTarget,
  debugTraceId,
  prefixEvents,
  forkAt,
  ignoredUsersSet,
  showHiddenEvents,
  keepIds,
}: UseThreadTimelineStateOptions) => {
  const thread = room.getThread(threadId);
  const [, refresh] = useReducer((revision: number) => revision + 1, 0);
  useEffect(() => {
    if (!thread) return undefined;
    return observeActiveThreadSyncGaps(room, thread, (converted) => {
      if (converted) onSyncGapRecovered?.(thread);
      refresh();
    });
  }, [onSyncGapRecovered, room, thread]);
  const roomTimelineSet = room.getUnfilteredTimelineSet();
  const threadTimelineSet = thread?.getUnfilteredTimelineSet();
  const threadLinkedTimelines = threadTimelineSet
    ? getLinkedTimelines(threadTimelineSet.getLiveTimeline())
    : [];
  const lastThreadTimeline = threadLinkedTimelines[threadLinkedTimelines.length - 1];
  const threadRenderState = useThreadRenderState({
    room,
    roomTimelineSet,
    threadTimelineSet,
    threadId,
    thread,
    threadInitialCacheHydrated,
    threadInitialSdkLoaded,
    threadFirstPaintHeld,
    decryptOpenKey,
    timelineRevision,
    detachedTarget,
    debugTraceId,
    prefixEvents,
    forkAt,
    ignoredUsersSet,
    showHiddenEvents,
    keepIds,
  });

  const threadEventMap = useMemo(() => {
    const eventMap = new Map<string, MatrixEvent>();
    threadRenderState.threadEvents.forEach((mEvent) => {
      const eventId = mEvent.getId();
      if (eventId) eventMap.set(eventId, mEvent);
    });
    return eventMap;
  }, [threadRenderState.threadEvents]);

  const threadBackwardPaginationToken =
    threadLinkedTimelines[0]?.getPaginationToken(Direction.Backward) ?? null;
  const canPaginateThreadBack = typeof threadBackwardPaginationToken === 'string';
  const canPaginateThreadFront =
    typeof lastThreadTimeline?.getPaginationToken(Direction.Forward) === 'string';

  return {
    ...threadRenderState,
    canPaginateThreadBack,
    canPaginateThreadFront,
    thread,
    threadBackwardPaginationToken,
    threadEventMap,
    threadTimelineSet,
  };
};
