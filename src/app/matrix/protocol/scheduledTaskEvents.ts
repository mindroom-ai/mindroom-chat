export const MINDROOM_SCHEDULED_TASK_EVENT = 'com.mindroom.scheduled.task';
export const MINDROOM_SCHEDULED_SLOT_EVENT = 'com.mindroom.scheduled.slot';
export const SCHEDULED_TASK_EVENT_TYPES: readonly string[] = [
  MINDROOM_SCHEDULED_TASK_EVENT,
  MINDROOM_SCHEDULED_SLOT_EVENT,
];

/** Whether a task with this status is still to run. */
export const isPendingScheduledTaskStatus = (status: unknown): boolean => status === 'pending';
export const isSettledScheduleSlotStatus = (status: unknown): boolean =>
  status === 'completed' || status === 'cancelled' || status === 'failed';
