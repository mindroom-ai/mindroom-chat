import { isRecord } from '../../lib/isRecord';
// Keep scheduledTaskContract and sha256 out of the initial bundle.
import {
  isPendingScheduledTaskStatus,
  isSettledScheduleSlotStatus,
  MINDROOM_SCHEDULED_SLOT_EVENT,
  MINDROOM_SCHEDULED_TASK_EVENT,
  SCHEDULED_TASK_EVENT_TYPES,
} from '../protocol/scheduledTaskEvents';

// The client shows only pending tasks. Legacy state can accumulate thousands of settled tasks
// (one room held 3,453, 4 MB), and the SDK saves each room's state twice. Keep settlements only
// when they might still mask a pending legacy task. Sender trust is checked after replay.

/** The SDK's sync accumulator: each joined room's current state is its `_currentState`. */
type SavedSync = { joinRooms?: Record<string, object> };

const isPendingTask = (event: unknown): boolean =>
  isRecord(event) && isRecord(event.content) && isPendingScheduledTaskStatus(event.content.status);

/** Drops settled schedules that cannot affect the pending view after replay. */
export const dropSettledScheduledTasks = (sync: SavedSync): void => {
  Object.values(sync.joinRooms ?? {}).forEach((room) => {
    const state = isRecord(room) ? room._currentState : undefined;
    if (!isRecord(state)) return;
    const legacy = state[MINDROOM_SCHEDULED_TASK_EVENT];
    for (const type of SCHEDULED_TASK_EVENT_TYPES) {
      const tasks = state[type];
      if (!isRecord(tasks)) continue;
      for (const [key, event] of Object.entries(tasks)) {
        if (isPendingTask(event)) continue;
        const content = isRecord(event) ? event.content : undefined;
        if (
          type === MINDROOM_SCHEDULED_SLOT_EVENT &&
          isRecord(legacy) &&
          isRecord(content) &&
          isSettledScheduleSlotStatus(content.status) &&
          typeof content.legacy_id === 'string' &&
          isPendingTask(legacy[content.legacy_id])
        )
          continue;
        delete tasks[key];
      }
      if (Object.keys(tasks).length === 0) delete state[type];
    }
  });
};
