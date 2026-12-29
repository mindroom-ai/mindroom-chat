import { M_POLL_START, RelationType, type Room } from 'matrix-js-sdk';
import { matchesEnum } from '../lib/matchesEnum';
import { isSilentScheduledEvent } from './protocol/silentScheduleRun';
import { MINDROOM_TOOL_APPROVAL_EVENT } from './protocol/toolApproval';
import { MessageEvent, StateEvent } from './types/room';

export type ThreadEventLike = {
  getId(): string | undefined;
  threadRootId?: string;
  getSender?(): string | undefined;
  getContent?(): Record<string, unknown>;
  getRelation?(): { rel_type?: string } | null | undefined;
  isRedaction?(): boolean;
};

export type VisibleThreadEventLike = ThreadEventLike & {
  getType?(): string | undefined;
  isRedacted?(): boolean;
};

export const THREAD_MESSAGE_EVENT_TYPES = [
  MessageEvent.RoomMessage,
  MessageEvent.RoomMessageEncrypted,
  M_POLL_START.name,
  M_POLL_START.altName,
] as const;
const VISIBLE_THREAD_TEXT_MESSAGE_EVENT_TYPES = new Set<string>(THREAD_MESSAGE_EVENT_TYPES);

const VISIBLE_THREAD_REPLY_EVENT_TYPES = new Set<string>([
  ...VISIBLE_THREAD_TEXT_MESSAGE_EVENT_TYPES,
  MessageEvent.Sticker,
  MINDROOM_TOOL_APPROVAL_EVENT,
  StateEvent.RoomMember,
  StateEvent.RoomName,
  StateEvent.RoomTopic,
  StateEvent.RoomAvatar,
]);

export const isThreadRelation = (event: ThreadEventLike): boolean => {
  const relationType = event.getRelation?.()?.rel_type;
  return !relationType || matchesEnum(relationType, RelationType.Thread);
};

/**
 * @returns true if the Matrix event TYPE is a renderable message envelope.
 *
 * NOTE: this gates on event TYPE (`m.room.message`, `m.room.encrypted`, or a
 * poll start), NOT on `content.msgtype`. Voice (`m.audio` + `m.voice`), image,
 * video, file, emote, location, and custom MindRoom msgtypes all pass as normal
 * `m.room.message` envelopes. The "TextMessage" suffix in this function name
 * is historical and misleading; do NOT introduce a `content.msgtype` allowlist
 * here. See ISSUE-088 for the regression that motivated this clarification.
 */
export const isVisibleThreadTextMessageEventType = (eventType: string | undefined): boolean =>
  !!eventType && VISIBLE_THREAD_TEXT_MESSAGE_EVENT_TYPES.has(eventType);

export const isVisibleThreadReplyEventType = (eventType: string | undefined): boolean =>
  !!eventType && VISIBLE_THREAD_REPLY_EVENT_TYPES.has(eventType);

export const isVisibleThreadReplyEvent = (event: VisibleThreadEventLike, room?: Room): boolean => {
  const eventId = event.getId();
  const { threadRootId } = event;
  if (!eventId || !threadRootId || eventId === threadRootId) return false;
  if (!isThreadRelation(event) || isSilentScheduledEvent(event, room)) return false;
  if (event.isRedacted?.() || event.isRedaction?.()) return false;

  return isVisibleThreadReplyEventType(event.getType?.());
};
