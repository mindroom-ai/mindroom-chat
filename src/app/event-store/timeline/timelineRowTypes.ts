import type { MatrixEvent } from 'matrix-js-sdk';
import { POLL_START_EVENT_TYPES, isPollRelationEventType } from '../polls/pollProtocol';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';
import { isPinnedState } from './roomPinHistory';
import {
  readSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
} from '../../matrix/protocol/silentScheduleRun';
import { reactionOrEditEvent } from '../../matrix/room';

/**
 * Which events get a row in the timeline, and how big media rows get. The renderer, the row
 * grouping and the height estimates all read these, so what is estimated is what renders.
 */

/** The kinds of message row the timeline draws. */
export type TimelineMessageKind = 'message' | 'approval' | 'encrypted' | 'sticker';

/** State events the timeline shows as a one-line notice; other state events get no row. */
export const NOTICE_STATE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'm.room.member',
  'm.room.name',
  'm.room.topic',
  'm.room.avatar',
]);

const MESSAGE_KINDS: ReadonlyMap<string, TimelineMessageKind> = new Map<
  string,
  TimelineMessageKind
>([
  ['m.room.message', 'message'],
  ...POLL_START_EVENT_TYPES.map((type) => [type, 'message'] as const),
  [MINDROOM_TOOL_APPROVAL_EVENT, 'approval'],
  ['m.sticker', 'sticker'],
  ['m.room.encrypted', 'encrypted'],
]);

/** How the timeline draws a message event, or undefined for a type it shows no message row for. */
export const getTimelineMessageKind = (eventType: string): TimelineMessageKind | undefined =>
  MESSAGE_KINDS.get(eventType);

/** Edits, reactions, redactions and unsupported event types have no timeline row. */
export const isRowlessTimelineEvent = (event: MatrixEvent): boolean =>
  isPollRelationEventType(event.getType()) ||
  reactionOrEditEvent(event) ||
  !!event.isRedaction?.() ||
  (event.getStateKey() !== undefined
    ? !NOTICE_STATE_EVENT_TYPES.has(event.getType()) && !isPinnedState(event)
    : !getTimelineMessageKind(event.getType()) && !readSilentRun(event));

/** A quiet run with no disclosure at this row is not a grouping or sizing boundary. */
export const isRowlessSilentRun = (event: MatrixEvent): boolean =>
  event.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE && isRowlessTimelineEvent(event);

/** Text message types; their body is only as wide as their text. */
export const TEXT_MSGTYPES: ReadonlySet<string> = new Set(['m.text', 'm.notice', 'm.emote']);

/** Pictures and videos show in a box of at most this size. */
export const MEDIA_MAX_SIZE = { width: 400, height: 300 } as const;
