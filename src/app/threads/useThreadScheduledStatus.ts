import { useMemo } from 'react';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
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
  const [refreshVersion, refresh] = useForceUpdate();
  const { statusMap, nextExpiryTs } = useMemo(() => {
    // Timer ticks should invalidate Date.now() usage inside scheduled-status derivation.
    void refreshVersion;
    return buildRoomThreadSchedules(
      threadRootId ? scheduledTaskEvents : [],
      Date.now(),
      threadRootId
    );
  }, [scheduledTaskEvents, threadRootId, refreshVersion]);
  const scheduledStatus = getThreadScheduledStatus(statusMap, threadRootId);
  const intervalMs =
    scheduledStatus.nextScheduledTs === undefined
      ? -1
      : getScheduledTimeUpdateInterval(scheduledStatus.nextScheduledTs);
  useInterval(refresh, intervalMs);
  // When there is no countdown to tick, wake only at the open thread's next expiry.
  useWorkflowDeadline(refresh, intervalMs < 0 ? nextExpiryTs : undefined);

  return scheduledStatus;
};
