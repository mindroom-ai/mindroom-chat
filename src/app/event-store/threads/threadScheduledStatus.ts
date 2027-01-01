import type { Room } from 'matrix-js-sdk';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import {
  isPendingScheduledTaskStatus,
  SCHEDULED_TASK_EVENT_TYPES,
  parseScheduleTimestamp,
  projectScheduledTasks,
} from '../../matrix/protocol/scheduledTaskContract';

export type ThreadScheduledStatus = {
  scheduledTaskCount: number;
  nextScheduledTs?: number;
  cronDescription?: string;
};

export const EMPTY_THREAD_SCHEDULED_STATUS: ThreadScheduledStatus = Object.freeze({
  scheduledTaskCount: 0,
});

export const buildRoomThreadSchedules = (
  scheduledTaskEvents: readonly MatrixEvent[],
  now = Date.now()
) => {
  const statusMap = new Map<string, ThreadScheduledStatus>();
  let nextExpiryTs: number | undefined;

  projectScheduledTasks(scheduledTaskEvents).forEach((parsedTask) => {
    if (!isPendingScheduledTaskStatus(parsedTask.status)) return;
    if (parsedTask.newThread) return;
    if (!parsedTask.threadId) return;

    const executeAtTs = parseScheduleTimestamp(parsedTask.executeAt);
    if (executeAtTs !== undefined) {
      if (executeAtTs <= now) return;
      // Display timestamps are suppressed for mixed recurring/timed schedules; deadlines aren't.
      nextExpiryTs = Math.min(nextExpiryTs ?? Infinity, executeAtTs);
    }

    const current = statusMap.get(parsedTask.threadId) ?? EMPTY_THREAD_SCHEDULED_STATUS;
    const previousTimestampsComplete =
      current.scheduledTaskCount === 0 || current.nextScheduledTs !== undefined;
    const nextScheduledTs =
      executeAtTs === undefined || !previousTimestampsComplete
        ? undefined
        : current.nextScheduledTs === undefined || executeAtTs < current.nextScheduledTs
          ? executeAtTs
          : current.nextScheduledTs;
    const cronDescription =
      current.scheduledTaskCount === 0 && executeAtTs === undefined
        ? parsedTask.cronDescription
        : undefined;

    statusMap.set(parsedTask.threadId, {
      scheduledTaskCount: current.scheduledTaskCount + 1,
      nextScheduledTs,
      ...(cronDescription ? { cronDescription } : {}),
    });
  });

  return { statusMap, nextExpiryTs };
};

export const buildRoomThreadScheduledStatusMap = (
  scheduledTaskEvents: readonly MatrixEvent[],
  now?: number
): Map<string, ThreadScheduledStatus> =>
  buildRoomThreadSchedules(scheduledTaskEvents, now).statusMap;

export const getThreadScheduledStatus = (
  scheduledStatusMap: ReadonlyMap<string, ThreadScheduledStatus>,
  threadRootId: string | undefined
): ThreadScheduledStatus =>
  threadRootId
    ? (scheduledStatusMap.get(threadRootId) ?? EMPTY_THREAD_SCHEDULED_STATUS)
    : EMPTY_THREAD_SCHEDULED_STATUS;

/** Same sender trust rule as the room's scheduled-task controls. Read once per index flush. */
export const getRoomThreadSchedules = (room: Room, now?: number, cacheTrustBinding = true) =>
  buildRoomThreadSchedules(
    SCHEDULED_TASK_EVENT_TYPES.flatMap((type) => room.currentState.getStateEvents(type)).filter(
      (event) => isTrustedMindroomAgent(event.getSender(), room.myUserId, room, cacheTrustBinding)
    ),
    now
  );
