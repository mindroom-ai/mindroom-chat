import { isTag, isText, type ChildNode } from 'domhandler';
import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import type { ClientConfig } from '../config/useClientConfig';
import { getKnownThreadReplyCount } from '../event-store/threads/threadUtils';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { isRecord } from '../lib/isRecord';
import { isEventOrderedAfter } from '../matrix/editEvent';
import { readAgentNotice } from '../matrix/protocol/agentNotices';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import {
  AI_RUN_METADATA_KEY,
  FINISHED_AI_RUN_STATUSES,
  getAiRunInfo,
  readAiRunStatus,
  readStreamStatus,
  RUN_ERROR_ACTION_KEY,
  SUCCESSFUL_STREAM_STATUSES,
} from '../matrix/protocol/aiRun';
import { CHAT_UI_ACTION_KEY } from '../matrix/protocol/chatUiProtocol';
import { readInteractiveQuestion } from '../matrix/protocol/interactiveQuestion';
import { getLongTextSource } from '../matrix/protocol/longText';
import { ORIGINAL_SENDER_KEY } from '../matrix/protocol/originalSender';
import { MINDROOM_SECRET_REQUEST_KEY } from '../matrix/protocol/secretRequest';
import { getContentToolTraceEvents, MINDROOM_TOOL_TRACE_KEY } from '../matrix/protocol/toolTrace';
import { THREAD_SUMMARY_METADATA_KEY } from '../matrix/protocol/threadSummary';
import {
  type TriggerWakeInfo,
  SOURCE_KIND_KEY,
  readTriggerWake,
} from '../matrix/protocol/triggerWake';
import { isToolApprovalContent } from '../matrix/protocol/toolApproval';
import { MODEL_SELECTION, MODEL_RESULT } from '../models/modelProtocol';
import { TRIGGER_HEALTH_KEY } from '../matrix/protocol/triggerHealth';
import { getEditedEvent, getLatestMessageContent, getPendingEdits } from '../matrix/room';
import { withoutLeadingToolBlocks } from '../messages/agent-run/toolRefDom';
import { scanToolMarkerLines, stripToolMarkerLines } from '../messages/messageCopyText';
import { getReplyTiming } from '../messages/replyTiming';
import { pickRenderer } from '../plugins/messageRenderers';
import { parseHtmlToDom } from '../rich-text/parseHtml';

export type QuietReplyContext = {
  room: Room;
  timelineSet?: EventTimelineSet;
  config?: ClientConfig;
  keepIds?: ReadonlySet<string>;
};

export type FoldedWake = {
  event: MatrixEvent;
  content: Record<string, unknown>;
  info?: TriggerWakeInfo;
};

export const trustedInRoom = (event: MatrixEvent, room: Room) =>
  event.getRoomId() === room.roomId &&
  isTrustedMindroomAgent(event.getSender(), room.myUserId, room);

const readCandidate = (
  event: MatrixEvent,
  { room, timelineSet, config, keepIds }: QuietReplyContext
) => {
  const id = event.getId();
  if (
    !id ||
    keepIds?.has(id) ||
    event.getType() !== 'm.room.message' ||
    event.getStateKey() !== undefined ||
    event.status ||
    event.isRedacted() ||
    isRowlessTimelineEvent(event) ||
    !trustedInRoom(event, room) ||
    (getKnownThreadReplyCount(event) ?? 0) > 0 ||
    (room.getThread?.(id)?.length ?? 0) > 0
  )
    return undefined;
  const original = event.getOriginalContent<Record<string, unknown>>();
  const set = room.getThread?.(event.threadRootId ?? '')?.timelineSet ?? timelineSet;
  const edit = getEditedEvent(id, event, set);
  if (
    edit?.status ||
    getPendingEdits(id, event, set).some((pending) => !edit || isEventOrderedAfter(pending, edit))
  )
    return undefined;
  const content = getLatestMessageContent(event, edit);
  if (
    [original, content].some(
      (revision) =>
        [
          CHAT_UI_ACTION_KEY,
          MINDROOM_SECRET_REQUEST_KEY,
          RUN_ERROR_ACTION_KEY,
          THREAD_SUMMARY_METADATA_KEY,
          TRIGGER_HEALTH_KEY,
          MODEL_SELECTION,
          MODEL_RESULT,
        ].some((key) => key in revision) ||
        isToolApprovalContent(event.getType(), revision) ||
        pickRenderer(
          config,
          {
            eventId: id,
            roomId: room.roomId,
            type: event.getType(),
            sender: event.getSender() ?? '',
            content: revision,
          },
          room.myUserId
        )
    ) ||
    readInteractiveQuestion(content, original)
  )
    return undefined;
  return { id, original, content, edit };
};

// A hook carrying a person's message is different from a dispatch authorized by that person.
const isUserRelay = (content: Record<string, unknown>) =>
  (content[SOURCE_KIND_KEY] === 'hook' && ORIGINAL_SENDER_KEY in content) ||
  content[SOURCE_KIND_KEY] === 'trusted_internal_relay';

const INPUT_KINDS = new Set([
  'message',
  'voice',
  'image',
  'media',
  'edit',
  'interactive_selection',
]);

export const readQuietWake = (
  event: MatrixEvent,
  context: QuietReplyContext
): FoldedWake | undefined => {
  const candidate = readCandidate(event, context);
  if (!candidate) return undefined;
  const { original, content } = candidate;
  const source = original[SOURCE_KIND_KEY];
  const notice = readAgentNotice(content, event.getTs());
  if (
    isUserRelay(original) ||
    isUserRelay(content) ||
    readStreamStatus(content) ||
    AI_RUN_METADATA_KEY in content ||
    (notice && notice.kind !== 'trigger-wake' && notice.kind !== 'todo-poke')
  )
    return undefined;
  const info = readTriggerWake(content) ?? undefined;
  if (
    !(typeof source === 'string' && source.trim() && !INPUT_KINDS.has(source)) &&
    !readTriggerWake(original)
  )
    return undefined;
  if (
    !info &&
    (getLongTextSource(content) ||
      (content.msgtype !== 'm.text' && content.msgtype !== 'm.notice') ||
      typeof content.body !== 'string' ||
      !content.body.trim())
  )
    return undefined;
  return { event, content, info };
};

const isQuietToken = (body: string) => body.trim().toLowerCase() === 'no_reply';
const plainProse = (nodes: ChildNode[], stripTools: boolean): string | undefined => {
  let text = '';
  for (const node of nodes) {
    if (isText(node)) text += node.data;
    else if (
      isTag(node) &&
      (node.name === 'p' || node.name === 'div' || node.name === 'br') &&
      !Object.keys(node.attribs).length
    ) {
      const prose = plainProse(
        stripTools ? withoutLeadingToolBlocks(node) : node.children,
        stripTools
      );
      if (prose === undefined) return undefined;
      text += `\n${prose}\n`;
    } else return undefined;
  }
  return text;
};

export const readQuietReply = (event: MatrixEvent, context: QuietReplyContext) => {
  const candidate = readCandidate(event, context);
  if (!candidate) return undefined;
  const { id, original, content, edit } = candidate;
  const { body, formatted_body: html, msgtype } = content;
  if (
    (msgtype !== 'm.text' && msgtype !== 'm.notice') ||
    typeof body !== 'string' ||
    isUserRelay(original) ||
    isUserRelay(content) ||
    getLongTextSource(content) ||
    readAgentNotice(content, event.getTs())
  )
    return undefined;
  const stream = readStreamStatus(content);
  const info = getAiRunInfo(content);
  const status = readAiRunStatus(content);
  if (
    (stream && !SUCCESSFUL_STREAM_STATUSES.has(stream)) ||
    (status && !FINISHED_AI_RUN_STATUSES.has(status)) ||
    !(stream || status) ||
    info?.error ||
    info?.endedFor
  )
    return undefined;
  const trace = getContentToolTraceEvents(content);
  if (trace?.some((call) => call.is_error === true)) return undefined;
  const markers =
    !isQuietToken(body) &&
    scanToolMarkerLines(body, typeof html === 'string' ? html : undefined, true, true);
  if (
    markers &&
    markers.toolRefs.some(
      (marker) =>
        marker && (marker.pending || trace?.[marker.index - 1]?.tool_name !== marker.toolName)
    )
  )
    return undefined;
  if (!isQuietToken(markers ? stripToolMarkerLines(markers) : body)) return undefined;
  if (typeof html === 'string' && !isQuietToken(plainProse(parseHtmlToDom(html), !!markers) ?? ''))
    return undefined;
  const start = event.getTs();
  const finish = getReplyTiming(start, content, edit)?.endTs;
  const rawTrace = content[MINDROOM_TOOL_TRACE_KEY];
  return {
    id,
    sender: event.getSender()!,
    content,
    outcome: 'no_report' as const,
    startedAt: finish === undefined ? undefined : start,
    endedAt: finish ?? start,
    truncated: isRecord(rawTrace) && rawTrace.content_truncated === true,
  };
};
