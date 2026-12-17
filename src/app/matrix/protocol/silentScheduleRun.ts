import { EventType, MsgType, RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { matchesEnum } from '../../lib/matchesEnum';
import { STREAM_STATUS_KEY, SUPPRESS_PUSH_KEY } from './aiRun';
import { isTrustedMindroomAgent } from './agentTrustStore';
import { QUIET_PROGRESS_KEY } from './metadata';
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

export const readSilentRun = (event: MatrixEvent) => {
  if (event.getType() !== SILENT_SCHEDULE_RUN_EVENT_TYPE || event.isRedacted()) return undefined;
  const id = event.getId();
  const sender = event.getSender();
  const content = event.getContent<Record<string, unknown>>();
  const run = content[RUN_KEY];
  if (!id || !sender || !isRecord(run) || run.version !== 1) return undefined;
  const { outcome, started_at_ms: startedAt, ended_at_ms: endedAt } = run;
  const taskId = text(run.task_id);
  const agent = text(run.agent_name);
  if (
    !taskId ||
    !agent ||
    !text(run.trigger_event_id) ||
    !timestamp(startedAt) ||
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

const hasQuietLiveStatus = (content: Record<string, unknown>): boolean => {
  const status = content[STREAM_STATUS_KEY];
  return (
    (status === 'pending' || status === 'streaming') &&
    content[QUIET_PROGRESS_KEY] === true &&
    content[SUPPRESS_PUSH_KEY] === true
  );
};

/** Live quiet progress is a property of this revision, not of the message's identity. */
export const hasQuietProgress = (content: Record<string, unknown>): boolean =>
  content.msgtype === MsgType.Notice && hasQuietLiveStatus(content);

/** The shown clear content, not an encrypted envelope or a flag inherited from an old edit. */
export const isTrustedQuietProgress = (
  event: MatrixEvent,
  room: Room | undefined,
  content: Record<string, unknown>
): boolean =>
  hasQuietProgress(content) &&
  matchesEnum(event.getType(), EventType.RoomMessage) &&
  event.getStateKey() === undefined &&
  !event.isRedacted() &&
  isScheduleSender(event.getSender(), event.getRoomId(), room);

/** A hint for delivery accounting only, while there is no clear content to consult. */
export const hasPendingQuietDecryption = (event: MatrixEvent, room?: Room): boolean =>
  !!event.isEncrypted?.() &&
  (!event.getClearContent?.() || event.isDecryptionFailure?.()) &&
  !event.isRedacted() &&
  hasQuietLiveStatus(event.getWireContent()) &&
  isScheduleSender(event.getSender(), event.getRoomId(), room);

/** A pending wire hint loses to a clear public revision, not to another quiet checkpoint. */
export const isQuietPreview = (
  event: MatrixEvent,
  room: Room | undefined,
  content: Record<string, unknown> | undefined,
  hasReplacement: boolean
): boolean =>
  (!!content && isTrustedQuietProgress(event, room, content)) ||
  ((!hasReplacement || (!!content && hasQuietProgress(content))) &&
    hasPendingQuietDecryption(event, room));

/** Delivery accounting for serialized search results and bundled replies. */
export const isTrustedQuietRawEvent = (
  event: {
    type?: unknown;
    sender?: unknown;
    room_id?: unknown;
    state_key?: unknown;
    content?: unknown;
  },
  content: unknown,
  room?: Room
): boolean =>
  event.state_key === undefined &&
  isRecord(content) &&
  ((event.type === EventType.RoomMessage && hasQuietProgress(content)) ||
    (event.type === EventType.RoomMessageEncrypted &&
      (content === event.content ? hasQuietLiveStatus(content) : hasQuietProgress(content)))) &&
  isScheduleSender(event.sender, event.room_id, room);
