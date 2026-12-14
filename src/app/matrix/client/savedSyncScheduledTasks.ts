import { isRecord } from '../../lib/isRecord';
import {
  isPendingScheduledTaskStatus,
  SCHEDULED_TASK_EVENT_TYPES,
} from '../protocol/scheduledTaskContract';

// The client shows only pending tasks. Legacy state can accumulate thousands of settled tasks
// (one room held 3,453, 4 MB), and the SDK saves each room's state twice. Keep only the pending
// occupants of both state types so saves and cold starts do not copy and replay settlements.

/** The SDK's sync accumulator: each joined room's current state is its `_currentState`. */
type SavedSync = { joinRooms?: Record<string, object> };

const isPendingTask = (event: unknown): boolean =>
  isRecord(event) && isRecord(event.content) && isPendingScheduledTaskStatus(event.content.status);

/** Drops every scheduled task that is not pending from the rooms' state in `sync`. */
export const dropSettledScheduledTasks = (sync: SavedSync): void => {
  Object.values(sync.joinRooms ?? {}).forEach((room) => {
    const state = isRecord(room) ? room._currentState : undefined;
    if (!isRecord(state)) return;
    for (const type of SCHEDULED_TASK_EVENT_TYPES) {
      const tasks = state[type];
      if (!isRecord(tasks)) continue;
      for (const [key, event] of Object.entries(tasks)) {
        if (!isPendingTask(event)) delete tasks[key];
      }
      if (Object.keys(tasks).length === 0) delete state[type];
    }
  });
};
