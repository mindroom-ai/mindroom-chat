import { EventType, RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isEventId } from '../../lib/matrixIds';
import { isRecord } from '../../lib/isRecord';
import { isEventOrderedAfter } from '../editEvent';
import { readReplyPhase, SUPPRESS_PUSH_KEY } from './aiRun';
import { isTrustedMindroomAgent } from './agentTrustStore';
import { MINDROOM_TOOL_TRACE_KEY } from './toolTrace';

export const SILENT_SCHEDULE_RUN_EVENT_TYPE = 'io.mindroom.scheduled.run';
export const SILENT_SCHEDULE_TRIGGER_EVENT_TYPE = 'io.mindroom.scheduled.trigger';
const SILENT_SCHEDULED_KEY = 'io.mindroom.silent_scheduled';
const RUN_KEY = 'io.mindroom.scheduled_run';

const hasSilentMarker = (content: unknown): boolean =>
  isRecord(content) && content[SILENT_SCHEDULED_KEY] === true;

const isScheduleCarrier = (type: unknown): boolean =>
  type === EventType.RoomMessage ||
  type === EventType.RoomMessageEncrypted ||
  type === SILENT_SCHEDULE_TRIGGER_EVENT_TYPE ||
  type === 'io.mindroom.route';

/** Retain possible wakes before discovery grants trust, without hiding them. */
export const isSilentScheduledWakeCandidate = (event: MatrixEvent): boolean =>
  event.getStateKey() === undefined &&
  isScheduleCarrier(event.getType()) &&
  (hasSilentMarker(event.getWireContent()) || hasSilentMarker(event.getContent()));

// History can omit room_id. Trust the owning room's account, never another signed-in client.
const isScheduleSender = (sender: unknown, roomId: unknown, room?: Room): boolean =>
  typeof sender === 'string' &&
  !!room &&
  (roomId === undefined || roomId === room.roomId) &&
  isTrustedMindroomAgent(sender, room.myUserId, room);

export const isSilentScheduledRawEvent = (
  event: {
    type?: unknown;
    sender?: unknown;
    state_key?: unknown;
    content?: unknown;
    room_id?: unknown;
  },
  room?: Room
): boolean =>
  event.state_key === undefined &&
  (event.type === SILENT_SCHEDULE_RUN_EVENT_TYPE ||
    (isScheduleCarrier(event.type) &&
      hasSilentMarker(event.content) &&
      isScheduleSender(event.sender, event.room_id, room)));

export const isSilentScheduledEvent = (
  event: {
    getType?: () => string | undefined;
    getSender?: () => string | undefined;
    getStateKey?: () => string | undefined;
    getWireContent?: () => unknown;
    getContent?: () => unknown;
    getRoomId?: () => string | undefined;
    getThread?: () => { room: Room } | undefined;
  },
  room?: Room
): boolean => {
  const wire = event.getWireContent?.();
  return isSilentScheduledRawEvent(
    {
      type: event.getType?.(),
      // Read the authenticated envelope, not the sender claimed in decrypted content.
      sender: event.getSender?.(),
      state_key: event.getStateKey?.(),
      room_id: event.getRoomId?.(),
      content: hasSilentMarker(wire) ? wire : event.getContent?.(),
    },
    room ?? event.getThread?.()?.room
  );
};

const referenceRoot = (relation: unknown): string | undefined =>
  isRecord(relation) && relation.rel_type === RelationType.Reference
    ? typeof relation.event_id === 'string'
      ? relation.event_id
      : ''
    : undefined;

/** A decryption hint for audit discovery, never a reason to suppress a message. */
export const isSilentRunAuditCandidate = (
  event: { type?: unknown; state_key?: unknown; content?: unknown } | undefined
): boolean =>
  !!event &&
  event.state_key === undefined &&
  (event.type === SILENT_SCHEDULE_RUN_EVENT_TYPE ||
    (event.type === EventType.RoomMessageEncrypted && hasSilentMarker(event.content)));

export const silentRunWireReference = (event: MatrixEvent): string | undefined =>
  isSilentRunAuditCandidate(event.event)
    ? referenceRoot(event.getWireContent()['m.relates_to'])
    : undefined;

export const silentRunTargets = (event: MatrixEvent): string[] => {
  const content = event.getContent<Record<string, unknown>>();
  const run = content[RUN_KEY];
  return [
    referenceRoot(event.getRelation()),
    referenceRoot(content['m.relates_to']),
    isRecord(run) ? text(run.thread_id) : undefined,
  ].filter((id): id is string => id !== undefined);
};

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value.trim() || undefined : undefined;
const timestamp = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= 8.64e15;

const readRunBase = (event: MatrixEvent, content: Record<string, unknown>) => {
  const id = event.getId();
  const sender = event.getSender();
  const run = content[RUN_KEY];
  if (!id || !sender || !isRecord(run) || run.version !== 1) return undefined;
  const taskId = text(run.task_id);
  const agent = text(run.agent_name);
  const startedAt = run.started_at_ms;
  if (!taskId || !agent || !text(run.trigger_event_id) || !timestamp(startedAt)) return undefined;
  return { id, sender, taskId, agent, startedAt, run };
};

export const readSilentRun = (event: MatrixEvent) => {
  if (event.getType() !== SILENT_SCHEDULE_RUN_EVENT_TYPE || event.isRedacted()) return undefined;
  const content = event.getContent<Record<string, unknown>>();
  const base = readRunBase(event, content);
  if (!base) return undefined;
  const { id, sender, taskId, agent, startedAt, run } = base;
  const { outcome, ended_at_ms: endedAt } = run;
  if (
    !timestamp(endedAt) ||
    endedAt < startedAt ||
    (outcome !== 'no_report' && outcome !== 'suppressed')
  ) {
    return undefined;
  }
  const trace = content[MINDROOM_TOOL_TRACE_KEY];
  return {
    id,
    taskId,
    sender,
    agent,
    outcome,
    startedAt,
    endedAt,
    content,
    description: text(run.description),
    prompt: text(run.prompt_preview),
    truncated:
      run.content_truncated === true || (isRecord(trace) && trace.content_truncated === true),
  };
};

export type SilentRun = NonNullable<ReturnType<typeof readSilentRun>>;

const hasQuietRunMarkers = (content: Record<string, unknown>): boolean =>
  hasSilentMarker(content) && content[SUPPRESS_PUSH_KEY] === true;

/** A provisional parent, not an audit or a replacement. Read routing from its original content. */
export const readRunningSilentRun = (event: MatrixEvent) => {
  if (
    event.getType() !== SILENT_SCHEDULE_RUN_EVENT_TYPE ||
    event.getStateKey() !== undefined ||
    event.status ||
    event.isRedacted()
  )
    return undefined;
  const content = event.getOriginalContent();
  const wire = event.getWireContent();
  const base = readRunBase(event, content);
  if (
    !base ||
    !isEventId(base.id) ||
    base.run.outcome !== 'running' ||
    !hasQuietRunMarkers(content) ||
    !hasQuietRunMarkers(wire) ||
    readReplyPhase(content) !== 'live'
  )
    return undefined;
  const { id, sender, run, startedAt } = base;
  const threadId = run.thread_id;
  const envelopeRelation: unknown = wire['m.relates_to'];
  const clear: unknown = content['m.relates_to'];
  if (threadId === undefined) {
    if (envelopeRelation !== undefined || clear !== undefined) return undefined;
  } else if (
    !isEventId(threadId) ||
    referenceRoot(envelopeRelation) !== threadId ||
    (clear !== undefined && referenceRoot(clear) !== threadId)
  )
    return undefined;
  return {
    event,
    id,
    sender,
    threadId: threadId ?? null,
    startedAt,
  };
};

export type RunningSilentRun = NonNullable<ReturnType<typeof readRunningSilentRun>>;

export const isSilentRunCheckpoint = (parent: MatrixEvent, edit: MatrixEvent): boolean =>
  !edit.status &&
  !edit.isRedacted() &&
  edit.getStateKey() === undefined &&
  edit.getSender() === parent.getSender() &&
  edit.getRoomId() === parent.getRoomId() &&
  edit.getWireType() === parent.getWireType() &&
  (edit.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE ||
    (edit.isEncrypted() && (!edit.getClearContent() || edit.isDecryptionFailure()))) &&
  edit.isRelation(RelationType.Replace) &&
  edit.getAssociatedId() === parent.getId() &&
  isEventOrderedAfter(edit, parent);
