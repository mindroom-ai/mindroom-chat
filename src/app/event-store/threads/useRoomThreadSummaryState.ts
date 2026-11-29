import { useMemo } from 'react';
import {
  runThreadSummaryBatch,
  storeThreadSummaryInState,
  type ThreadSummaryWriter,
  useThreadSummaryStateMap,
} from './threadSummaryState';

type UseRoomThreadSummaryStateOptions = {
  roomId: string;
  sessionId: string;
};

export const useRoomThreadSummaryState = ({
  roomId,
  sessionId,
}: UseRoomThreadSummaryStateOptions) => {
  const summaryMap = useThreadSummaryStateMap({ roomId, sessionId });

  const storeThreadSummary = useMemo(() => {
    const write: ThreadSummaryWriter = (threadRootId, ...infos) => {
      storeThreadSummaryInState(sessionId, roomId, threadRootId, ...infos);
    };
    write.batch = (publish) => runThreadSummaryBatch(sessionId, roomId, publish);
    return write;
  }, [roomId, sessionId]);

  return {
    summaryMap,
    storeThreadSummary,
  };
};
