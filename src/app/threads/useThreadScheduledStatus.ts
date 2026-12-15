import { useCallback, useMemo, useState } from 'react';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { useInterval } from '../lib/hooks/useInterval';
import {
  buildRoomThreadSchedules,
  getThreadScheduledStatus,
  type ThreadScheduledStatus,
} from '../event-store/threads/threadScheduledStatus';
import { useWorkflowDeadline } from './cross-room/useWorkflowDeadline';
import { getScheduledTimeUpdateInterval } from './overview/compactThreadCardUtils';
import { useScheduledTaskEvents } from '../schedules/useScheduledTaskEvents';

export const useThreadScheduledStatus = (
  room: Room,
  threadRootId: string | undefined
): ThreadScheduledStatus => {
  const scheduledTaskEvents = useScheduledTaskEvents(room);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const refresh = useCallback(() => {
    setRefreshVersion((version) => version + 1);
  }, []);

  const { scheduledStatus, nextExpiryTs } = useMemo(() => {
    // Timer ticks should invalidate Date.now() usage inside scheduled-status derivation.
    void refreshVersion;
    const { statusMap, nextExpiryTs } = buildRoomThreadSchedules(scheduledTaskEvents);
    return { scheduledStatus: getThreadScheduledStatus(statusMap, threadRootId), nextExpiryTs };
  }, [scheduledTaskEvents, threadRootId, refreshVersion]);
  const intervalMs =
    scheduledStatus.nextScheduledTs === undefined
      ? -1
      : getScheduledTimeUpdateInterval(scheduledStatus.nextScheduledTs);
  useInterval(refresh, intervalMs);
  const mayHaveMixedSchedules =
    scheduledStatus.nextScheduledTs === undefined && scheduledStatus.scheduledTaskCount > 1;
  useWorkflowDeadline(refresh, mayHaveMixedSchedules ? nextExpiryTs : undefined);

  return scheduledStatus;
};
