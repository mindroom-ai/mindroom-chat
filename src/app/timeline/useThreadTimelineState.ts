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
  onSyncGapRecovered,
  ...renderOptions
}: UseThreadTimelineStateOptions) => {
  const { threadId } = renderOptions;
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
    ...renderOptions,
    room,
    roomTimelineSet,
    threadTimelineSet,
    thread,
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
