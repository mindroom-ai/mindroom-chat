import {
  EventType,
  MsgType,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import parseHtml from 'html-dom-parser';
import { hasChildren, isTag, isText, type AnyNode } from 'domhandler';
import { isRecord } from '../lib/isRecord';
import { matchesEnum } from '../lib/matchesEnum';
import { isJoined } from '../matrix/state/roomList';
import { isRoomArchived } from '../matrix/state/archivedRooms';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { getSyncedEdit } from '../matrix/client/syncedEdits';
import { getSerializedRelationEvent } from '../matrix/editEvent';
import { trimReplyFromBody, resolveMessageEdits } from '../matrix/room';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import {
  getThreadSummaryEventInfo,
  isThreadSummaryContent,
} from '../matrix/protocol/threadSummary';
import { isAiRunStreaming } from '../matrix/protocol/aiRun';
import { readAgentNotice } from '../matrix/protocol/agentNotices';
import { isRenderableEvent } from '../event-store/timeline/roomTimelineEvents';

export type RecallDocument = {
  kind: 'message' | 'title';
  roomId: string;
  eventId: string;
  threadRootId?: string;
  sender: string;
  timestamp: number;
  sourceIds: string[];
  revision: string;
  encrypted: boolean;
  text: string;
};
export const recallTargetKey = (kind: RecallDocument['kind'], roomId: string, eventId: string) =>
  JSON.stringify([kind, roomId, eventId]);
export const documentKey = (doc: RecallDocument) =>
  recallTargetKey(doc.kind, doc.roomId, doc.eventId);

export const recallRoomVisible = (mx: MatrixClient, room: Room) =>
  !isClientDeactivated(mx) &&
  mx.getRoom(room.roomId) === room &&
  isJoined(room) &&
  !room.isSpaceRoom() &&
  !isRoomArchived(room.getAccountData('io.mindroom.archived')?.getContent()) &&
  !room.currentState.getStateEvents(EventType.RoomTombstone, '');

const visibleHtml = (nodes: AnyNode[]): string =>
  nodes
    .map((node) => {
      if (isText(node)) return node.data;
      if (
        !isTag(node) ||
        ['mx-reply', 'script', 'style', 'template'].includes(node.name) ||
        'hidden' in node.attribs ||
        'data-mx-spoiler' in node.attribs ||
        node.attribs['aria-hidden'] === 'true'
      )
        return '';
      const text = hasChildren(node) ? visibleHtml(node.children) : '';
      return /^(p|div|li|h[1-6]|br|pre|tr|blockquote)$/.test(node.name) ? ` ${text} ` : text;
    })
    .join('');

const clean = (text: string) =>
  text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(?:\*\*|__|~~|`+)/g, '')
    .replace(/(^|\s)#{1,6}\s+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

const readable = (event: MatrixEvent, room: Room, ignored: Set<string>) => {
  const id = event.getId();
  return (
    !!id &&
    !!event.getSender() &&
    !event.status &&
    event.getRoomId() === room.roomId &&
    matchesEnum(event.getType(), EventType.RoomMessage) &&
    !event.isDecryptionFailure() &&
    !isKnownRedactedEventId(room, id) &&
    isRenderableEvent(event, room, undefined, ignored, false, true, true, true)
  );
};
const hiddenKeys = [
  'io.mindroom.secret_request',
  'io.mindroom.submission',
  'io.mindroom.compaction',
  'io.mindroom.chat_ui',
  'io.mindroom.tool_approval',
  'io.mindroom.handoff',
];
const hidden = (content: Record<string, unknown>) => hiddenKeys.some((key) => key in content);
const eligibleText = (content: Record<string, unknown>, ts: number) =>
  !hidden(content) &&
  !isThreadSummaryContent(content) &&
  !isAiRunStreaming(content) &&
  !readAgentNotice(content, ts) &&
  [MsgType.Text, MsgType.Emote, MsgType.Notice].some((type) => type === content.msgtype);

const replacements = (room: Room, event: MatrixEvent, edits: MatrixEvent[], mx?: MatrixClient) =>
  [
    ...edits,
    event.replacingEvent(),
    getSerializedRelationEvent(event, RelationType.Replace),
    mx ? getSyncedEdit(event.getId()!, mx) : undefined,
  ].filter((edit): edit is MatrixEvent => {
    const id = edit?.getId();
    return (
      !!edit &&
      !!id &&
      !edit.status &&
      !isKnownRedactedEventId(room, id) &&
      edit.getRoomId() === room.roomId
    );
  });

export function projectRecallMessage(
  room: Room,
  event: MatrixEvent,
  edits: MatrixEvent[],
  root: MatrixEvent | undefined,
  ignored: Set<string>,
  mx?: MatrixClient
): RecallDocument | undefined {
  if (!readable(event, room, ignored)) return undefined;
  const eventId = event.getId()!;
  const relation = event.getRelation();
  const threadRootId =
    event.threadRootId ??
    (relation?.rel_type === RelationType.Thread ? relation.event_id : undefined);
  if (
    threadRootId &&
    threadRootId !== eventId &&
    (!root || root.getId() !== threadRootId || !readable(root, room, ignored))
  )
    return undefined;
  const original = event.getOriginalContent<Record<string, unknown>>();
  if (
    hidden(original) ||
    isThreadSummaryContent(original) ||
    readAgentNotice(original, event.getTs())
  )
    return undefined;
  const { shown, content: effective } = resolveMessageEdits(
    event,
    replacements(room, event, edits, mx)
  );
  if (!isRecord(effective) || !eligibleText(effective, event.getTs())) return undefined;
  const text = clean(
    typeof effective.formatted_body === 'string' && effective.format === 'org.matrix.custom.html'
      ? visibleHtml(parseHtml(effective.formatted_body))
      : typeof effective.body === 'string'
        ? trimReplyFromBody(effective.body)
        : ''
  );
  if (!text) return undefined;
  return {
    kind: 'message',
    roomId: room.roomId,
    eventId,
    threadRootId,
    sender: event.getSender()!,
    timestamp: event.getTs(),
    sourceIds: [
      ...new Set([eventId, threadRootId, shown?.getId()].filter((id): id is string => !!id)),
    ],
    revision: shown?.getId() ?? eventId,
    encrypted:
      room.hasEncryptionStateEvent() ||
      event.isEncrypted() ||
      !!shown?.isEncrypted() ||
      !!root?.isEncrypted(),
    text,
  };
}

/** Rehydrate title evidence, rather than embedding the summary snapshot's potentially old text. */
export function projectRecallTitle(
  room: Room,
  root: MatrixEvent,
  notice: MatrixEvent,
  edits: MatrixEvent[],
  ignored: Set<string>,
  mx?: MatrixClient
) {
  if (
    !readable(root, room, ignored) ||
    !readable(notice, room, ignored) ||
    hidden(root.getOriginalContent()) ||
    hidden(notice.getOriginalContent()) ||
    !isThreadSummaryContent(notice.getOriginalContent())
  )
    return undefined;
  const { shown, content } = resolveMessageEdits(notice, replacements(room, notice, edits, mx));
  if (hidden(content) || !isThreadSummaryContent(content)) return undefined;
  const info = getThreadSummaryEventInfo({
    getContent: () => content,
    getId: () => notice.getId(),
    getTs: () => notice.getTs(),
    replacingEvent: () => shown ?? null,
  });
  const text = clean(info?.summaryText ?? '');
  if (!info || !text) return undefined;
  const eventId = root.getId()!;
  const document: RecallDocument = {
    kind: 'title',
    roomId: room.roomId,
    eventId,
    threadRootId: eventId,
    sender: notice.getSender()!,
    timestamp: info.eventTs ?? notice.getTs(),
    sourceIds: [
      eventId,
      notice.getId()!,
      ...(info.replacingEventId ? [info.replacingEventId] : []),
    ],
    revision: info.replacingEventId ?? notice.getId()!,
    encrypted:
      room.hasEncryptionStateEvent() ||
      root.isEncrypted() ||
      notice.isEncrypted() ||
      !!shown?.isEncrypted(),
    text,
  };
  return { document, info };
}

export function splitRecallText(text: string) {
  const parts: { start: number; end: number }[] = [];
  let start = 0;
  const cutsPair = (at: number) =>
    /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(at - 1, at + 1));
  while (start < text.length) {
    let end = Math.min(start + 800, text.length);
    if (end < text.length) {
      const nearEnd = text.slice(end - 150, end);
      const boundary = Math.max(
        nearEnd.lastIndexOf('. '),
        nearEnd.lastIndexOf('? '),
        nearEnd.lastIndexOf('! ')
      );
      if (boundary >= 0) end += boundary + 1 - 150;
      if (cutsPair(end)) end--;
    }
    parts.push({ start, end });
    if (end === text.length) break;
    start = end - 100;
    if (cutsPair(start)) start--;
  }
  return parts;
}
