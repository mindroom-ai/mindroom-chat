import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import { isRecord } from '../../lib/isRecord';

export const MINDROOM_SCHEDULED_TASK_EVENT = 'com.mindroom.scheduled.task';
export const MINDROOM_SCHEDULED_SLOT_EVENT = 'com.mindroom.scheduled.slot';
export const SCHEDULED_TASK_EVENT_TYPES: readonly string[] = [
  MINDROOM_SCHEDULED_TASK_EVENT,
  MINDROOM_SCHEDULED_SLOT_EVENT,
];

// Underscores can occur within either token, so match by width, not by delimiter.
const SLOT_TASK_ID = /^s1_([A-Za-z0-9_-]{16})_[A-Za-z0-9_-]{16}$/;

/** Whether a task with this status is still to run: the only tasks the client shows or keeps. */
export const isPendingScheduledTaskStatus = (status: unknown): boolean => status === 'pending';

type ScheduledTaskDetails = {
  scheduleType?: 'once' | 'cron';
  message?: string;
  description?: string;
  cronExpression?: string;
  cronTimezone?: string;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
  model?: string | null;
  silent?: boolean;
  isConditional?: boolean;
  preApprovedCall?: boolean;
  historyLimit?: number | null;
  sourceEventId?: string;
};

type ParsedWorkflow = ScheduledTaskDetails & {
  threadId?: string | null;
  newThread?: boolean;
  executeAt?: string | null;
};

export type ParsedScheduledTask = ScheduledTaskDetails & {
  taskId: string;
  status: string;
  threadId: string | null;
  newThread: boolean;
  executeAt: string | null;
  cronDescription?: string;
};

export const parseScheduleTimestamp = (value: string | null | undefined): number | undefined => {
  if (!value) return undefined;
  // The scheduler treats offset-free ISO datetimes as UTC.
  const iso = value.replace(' ', 'T');
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(iso)
    ? `${iso}Z`
    : iso;
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? timestamp : undefined;
};

const parseThreadId = (value: unknown): string | null | undefined => {
  if (typeof value === 'string') return value;
  if (value === null) return null;
  return undefined;
};

const parseNewThread = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;

const parseScheduledAt = (value: unknown): string | null | undefined => {
  if (typeof value === 'string') return value;
  if (value === null) return null;
  return undefined;
};

const parseCronDescription = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const description = value.trim();
  return description || undefined;
};

const parseDetails = (value: Record<string, unknown>): ScheduledTaskDetails => {
  const details: ScheduledTaskDetails = {};
  const strings = {
    message: 'message',
    description: 'description',
    cronTimezone: 'cron_timezone',
    createdBy: 'created_by',
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    sourceEventId: 'source_event_id',
  } as const;
  (Object.keys(strings) as (keyof typeof strings)[]).forEach((key) => {
    const field = value[strings[key]];
    if (typeof field === 'string' && field.trim()) details[key] = field;
  });
  if (value.schedule_type === 'once' || value.schedule_type === 'cron') {
    details.scheduleType = value.schedule_type;
  }
  if (typeof value.silent === 'boolean') details.silent = value.silent;
  if (typeof value.is_conditional === 'boolean') details.isConditional = value.is_conditional;
  if (typeof value.pre_approved_call === 'boolean')
    details.preApprovedCall = value.pre_approved_call;
  if (value.model === null) details.model = null;
  if (typeof value.model === 'string') details.model = value.model.trim() || null;
  if (value.history_limit === null) details.historyLimit = null;
  if (
    typeof value.history_limit === 'number' &&
    Number.isInteger(value.history_limit) &&
    value.history_limit >= 0
  ) {
    details.historyLimit = value.history_limit;
  }
  const cron = value.cron_schedule;
  if (cron && typeof cron === 'object' && !Array.isArray(cron)) {
    const fields = ['minute', 'hour', 'day', 'month', 'weekday'].map(
      (key) => (cron as Record<string, unknown>)[key] ?? '*'
    );
    if (fields.every((field) => typeof field === 'string' && field.trim())) {
      details.cronExpression = fields.join(' ');
    }
  }
  return details;
};

const parseWorkflow = (workflow: unknown, slotRoomId?: string): ParsedWorkflow | null => {
  if (workflow === undefined && slotRoomId === undefined) return {};

  let parsedWorkflow: unknown = workflow;

  if (typeof workflow === 'string') {
    try {
      parsedWorkflow = JSON.parse(workflow);
    } catch {
      return null;
    }
  }

  if (!isRecord(parsedWorkflow)) return null;
  // Slots need the backend's required workflow fields, not just a matching room.
  if (
    slotRoomId !== undefined &&
    (parsedWorkflow.room_id !== slotRoomId ||
      (parsedWorkflow.schedule_type !== 'once' && parsedWorkflow.schedule_type !== 'cron') ||
      typeof parsedWorkflow.message !== 'string' ||
      typeof parsedWorkflow.description !== 'string' ||
      typeof parsedWorkflow.created_by !== 'string' ||
      !parsedWorkflow.created_by)
  ) {
    return null;
  }

  const {
    thread_id: threadIdValue,
    new_thread: newThreadValue,
    execute_at: executeAtValue,
    scheduled_at: scheduledAtValue,
  } = parsedWorkflow;

  return {
    ...parseDetails(parsedWorkflow),
    threadId: parseThreadId(threadIdValue),
    newThread: parseNewThread(newThreadValue),
    executeAt:
      parseScheduledAt(executeAtValue) ??
      (slotRoomId === undefined ? parseScheduledAt(scheduledAtValue) : undefined) ??
      null,
  };
};

export const parseScheduledTaskStateEvent = (event: MatrixEvent): ParsedScheduledTask | null => {
  const type = event.getType();
  if (!SCHEDULED_TASK_EVENT_TYPES.includes(type)) return null;
  const isSlot = type === MINDROOM_SCHEDULED_SLOT_EVENT;
  const stateKey = event.getStateKey();
  if (typeof stateKey !== 'string') return null;

  const content: unknown = event.getContent();
  if (!isRecord(content)) return null;

  const { status, cron_description: topLevelCronDescription, workflow } = content;
  if (typeof status !== 'string') return null;

  let taskId = stateKey;
  let slotRoomId: string | undefined;
  if (isSlot) {
    const { task_id: logicalId, owner, revision } = content;
    if (typeof logicalId !== 'string') return null;
    const slot = SLOT_TASK_ID.exec(logicalId)?.[1];
    slotRoomId = event.getRoomId();
    if (!slot || stateKey !== `v1:${slot}` || !slotRoomId || typeof workflow !== 'string')
      return null;
    if (typeof owner !== 'string' || !owner.trim()) return null;
    if (isPendingScheduledTaskStatus(status)) {
      if (typeof revision !== 'string' || !revision.trim()) return null;
    } else if (status !== 'completed' && status !== 'cancelled' && status !== 'failed') {
      return null;
    }
    taskId = logicalId;
  } else if (SLOT_TASK_ID.test(stateKey)) {
    // Cancellation routes a slot-shaped ID to its slot, never to legacy state.
    return null;
  }

  const parsedWorkflow = parseWorkflow(workflow, slotRoomId);
  // Slot task details and routing come from the workflow, not legacy top-level fields.
  const topLevel: Record<string, unknown> = isSlot
    ? { created_at: content.created_at, updated_at: content.updated_at }
    : content;
  const parsedTopLevelThreadId = parseThreadId(topLevel.thread_id);
  const parsedTopLevelNewThread = parseNewThread(topLevel.new_thread);
  const parsedTopLevelExecuteAt =
    parseScheduledAt(topLevel.execute_at) ?? parseScheduledAt(topLevel.scheduled_at);
  const cronDescription = parseCronDescription(topLevelCronDescription);

  if (
    parsedWorkflow === null &&
    (isSlot || parsedTopLevelThreadId === undefined || parsedTopLevelNewThread === undefined)
  ) {
    return null;
  }

  return {
    ...parsedWorkflow,
    ...parseDetails(topLevel),
    taskId,
    status,
    threadId:
      parsedTopLevelThreadId !== undefined
        ? parsedTopLevelThreadId
        : (parsedWorkflow?.threadId ?? null),
    newThread: parsedTopLevelNewThread ?? parsedWorkflow?.newThread ?? false,
    executeAt: parsedTopLevelExecuteAt ?? parsedWorkflow?.executeAt ?? null,
    ...(cronDescription ? { cronDescription } : {}),
  };
};
