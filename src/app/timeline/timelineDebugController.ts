import { useEffect, useMemo } from 'react';
import { createTimelineDebugTrace, logTimelineDebug } from '../diagnostics/timelineDebug';

export const useRoomTimelineDebugTraceId = (roomId: string, eventId: string | undefined) => {
  const traceId = useMemo(() => createTimelineDebugTrace('room-open', roomId), [roomId]);
  useEffect(() => {
    logTimelineDebug(traceId, 'init', { eventId, roomId, threadId: undefined });
  }, [eventId, roomId, traceId]);
  return traceId;
};
