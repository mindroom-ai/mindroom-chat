import { isTag, isText, type ChildNode } from 'domhandler';
import { RelationType, type EventTimelineSet, type MatrixEvent, type Room } from 'matrix-js-sdk';
import type { ClientConfig } from '../config/useClientConfig';
import { getKnownThreadReplyCount } from '../event-store/threads/threadUtils';
import type { ThreadRecord } from '../event-store/threads/types';
import { hasReplyOrReaction } from '../event-store/timeline/attachmentSendPresentation';
import {
  isPossibleNativeAttachmentCaption,
  relatedAttachmentIdentity,
} from '../event-store/timeline/completeAttachmentSends';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { isRecord } from '../lib/isRecord';
import { isEventOrderedAfter } from '../matrix/editEvent';
import { readAgentNotice } from '../matrix/protocol/agentNotices';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import {
  AI_RUN_METADATA_KEY,
  getAiRunInfo,
  hasSuccessfulStreamStatus,
  isFinishedAgentReply,
  readStreamStatus,
  RUN_ERROR_ACTION_KEY,
} from '../matrix/protocol/aiRun';
import { COMPACTIONS_CONTENT_KEY, readReplyCompactions } from '../matrix/protocol/compactions';
import { LIVE_COMPACTIONS_KEY } from '../messages/live/useLiveReplyContent';
import { CHAT_UI_ACTION_KEY } from '../matrix/protocol/chatUiProtocol';
import { readInteractiveQuestion } from '../matrix/protocol/interactiveQuestion';
import {
  getCachedLongTextContent,
  getLongTextSource,
  hasLongTextMetadata,
} from '../matrix/protocol/longText';
import { ORIGINAL_SENDER_KEY } from '../matrix/protocol/originalSender';
import { MINDROOM_SECRET_REQUEST_KEY } from '../matrix/protocol/secretRequest';
import { getContentToolTraceEvents, MINDROOM_TOOL_TRACE_KEY } from '../matrix/protocol/toolTrace';
import { HOOK_SOURCE_KEY } from '../matrix/protocol/todoPoke';
import { THREAD_SUMMARY_METADATA_KEY } from '../matrix/protocol/threadSummary';
import {
  EXTERNAL_TRIGGER_ID_KEY,
  REACTIVE_TRIGGER_ID_KEY,
  SOURCE_KIND_KEY,
  readTriggerWake,
} from '../matrix/protocol/triggerWake';
import { isToolApprovalContent } from '../matrix/protocol/toolApproval';
import { MODEL_SELECTION, MODEL_RESULT } from '../models/modelProtocol';
import { TRIGGER_HEALTH_KEY } from '../matrix/protocol/triggerHealth';
import { getEditedEvent, getLatestMessageContent, getPendingEdits } from '../matrix/room';
import { MINDROOM_TOOL_REF_ICON, parseToolRefText } from '../messages/html/blocks';
import { withoutLeadingToolBlocks } from '../messages/agent-run/toolRefDom';
import { scanToolMarkerLines } from '../messages/messageCopyText';
import { getReplyTiming } from '../messages/replyTiming';
import { pickRenderer } from '../plugins/messageRenderers';
import { parseHtmlToDom } from '../rich-text/parseHtml';

export type QuietReplyContext = {
  room: Room;
  timelineSet?: EventTimelineSet;
  config?: ClientConfig;
  threadRecords?: ReadonlyMap<string, ThreadRecord>;
  showThreadRepliesInRoom?: boolean;
  forksByThread?: ReadonlyMap<string, unknown>;
  relatedAttachmentKeys?: readonly string[];
  keepIds?: ReadonlySet<string>;
  keepWakes?: boolean;
  keepWakeId?: string;
};

export type FoldedWake = {
  event: MatrixEvent;
  content: Record<string, unknown>;
  notice?: Extract<
    NonNullable<ReturnType<typeof readAgentNotice>>,
    { kind: 'trigger-wake' | 'todo-poke' }
  >;
};

export const trustedInRoom = (event: MatrixEvent, room: Room) =>
  event.getRoomId() === room.roomId &&
  isTrustedMindroomAgent(event.getSender(), room.myUserId, room);

const readCandidate = (
  event: MatrixEvent,
  { room, timelineSet, config, keepIds, threadRecords, relatedAttachmentKeys }: QuietReplyContext,
  resolve: (
    original: Record<string, unknown>,
    latest: Record<string, unknown>
  ) => Record<string, unknown> | undefined,
  loadedRootReplies = 0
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
    !trustedInRoom(event, room)
  )
    return undefined;
  const original = event.getOriginalContent<Record<string, unknown>>();
  const set = room.getThread?.(event.threadRootId ?? '')?.timelineSet ?? timelineSet;
  const edit = getEditedEvent(id, event, set);
  const latest = getLatestMessageContent(event, edit);
  const content = resolve(original, latest);
  if (
    !content ||
    (getKnownThreadReplyCount(event) ?? 0) > loadedRootReplies ||
    (room.getThread?.(id)?.length ?? 0) > loadedRootReplies ||
    (threadRecords?.get(id)?.status.replyCount ?? 0) > loadedRootReplies ||
    hasReplyOrReaction(
      room,
      event,
      timelineSet ?? room.getUnfilteredTimelineSet(),
      loadedRootReplies ? 0 : undefined
    ) ||
    (original.msgtype === 'm.text' &&
      (latest.msgtype === 'm.text' || latest.msgtype === 'm.file') &&
      relatedAttachmentKeys?.length &&
      relatedAttachmentIdentity(event, relatedAttachmentKeys, original)) ||
    isPossibleNativeAttachmentCaption(original, latest) ||
    edit?.status ||
    getPendingEdits(id, event, set).some((pending) => !edit || isEventOrderedAfter(pending, edit))
  )
    return undefined;
  if (
    (latest === content ? [original, content] : [original, latest, content]).some(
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
    readInteractiveQuestion(latest, original) ||
    (latest !== content && readInteractiveQuestion(content))
  )
    return undefined;
  return { id, original, latest, content, edit };
};

// Fold attribution only: room-mode agent replies omit the quote and use the unquoted link.
export const quietReplyTarget = (event: MatrixEvent): string | undefined => {
  const relation =
    event.getWireContent()['m.relates_to'] ??
    event.getOriginalContent<Record<string, unknown>>()['m.relates_to'];
  if (
    !isRecord(relation) ||
    relation.is_falling_back ||
    (relation.rel_type !== undefined && relation.rel_type !== RelationType.Thread)
  )
    return undefined;
  const explicitId = (link: unknown) =>
    isRecord(link) && typeof link.event_id === 'string' ? link.event_id : undefined;
  const quoted = explicitId(relation['m.in_reply_to']);
  const unquoted = explicitId(relation['io.mindroom.in_reply_to']);
  return quoted && unquoted && quoted !== unquoted ? undefined : (quoted ?? unquoted);
};

// A hook carrying a person's message is different from a dispatch authorized by that person.
const isUserRelay = (content: Record<string, unknown>) => {
  const kind = content[SOURCE_KIND_KEY];
  const source = content[HOOK_SOURCE_KEY];
  return (
    kind === 'trusted_internal_relay' ||
    (ORIGINAL_SENDER_KEY in content &&
      (kind === 'hook' ||
        (kind === 'hook_dispatch' && typeof source === 'string' && source.startsWith('slack/'))))
  );
};

// Matches backend dispatch_source.py's automation kinds, not arbitrary agent messages.
const AUTOMATION_KINDS: ReadonlySet<unknown> = new Set([
  'scheduled',
  'hook',
  'hook_dispatch',
  'external_trigger',
  'reactive_trigger',
  'silent_scheduled',
]);

export const readQuietWake = (
  event: MatrixEvent,
  context: QuietReplyContext,
  loadedRootReplies?: number
): FoldedWake | undefined => {
  if (event.getId() === context.keepWakeId) return undefined;
  const candidate = readCandidate(
    event,
    context,
    (original, latest) => {
      if (
        !AUTOMATION_KINDS.has(original[SOURCE_KIND_KEY]) &&
        !(
          original[SOURCE_KIND_KEY] === undefined &&
          (REACTIVE_TRIGGER_ID_KEY in original || EXTERNAL_TRIGGER_ID_KEY in original)
        )
      )
        return undefined;
      const source = getLongTextSource(latest);
      if (!source) return latest;
      // Only dedicated trigger disclosures can hydrate a wake that is already folded.
      return (
        getCachedLongTextContent(source, context.room.client) ??
        (readTriggerWake(latest) ? latest : undefined)
      );
    },
    loadedRootReplies
  );
  if (!candidate) return undefined;
  const { original, latest, content } = candidate;
  const trigger = getLongTextSource(content) && readTriggerWake(content);
  const notice =
    readAgentNotice(content, event.getTs()) ??
    (trigger ? { kind: 'trigger-wake' as const, wake: trigger } : undefined);
  if (
    [original, latest, content].some(isUserRelay) ||
    [latest, content].some(
      (revision) => readStreamStatus(revision) || AI_RUN_METADATA_KEY in revision
    ) ||
    (latest !== content && readAgentNotice(latest, event.getTs())) ||
    (notice && notice.kind !== 'trigger-wake' && notice.kind !== 'todo-poke')
  )
    return undefined;
  if (
    !AUTOMATION_KINDS.has(original[SOURCE_KIND_KEY]) &&
    notice?.kind !== 'trigger-wake' &&
    (original === content || !readTriggerWake(original))
  )
    return undefined;
  if (
    !notice &&
    (hasLongTextMetadata(content) ||
      (content.msgtype !== 'm.text' && content.msgtype !== 'm.notice') ||
      typeof content.body !== 'string' ||
      !content.body.trim())
  )
    return undefined;
  return { event, content, notice: notice ?? undefined };
};

const isQuietToken = (body: string) => /^\s*no_reply\s*$/i.test(body);
const isQuietWithMarkerLines = (body: string) => {
  if (!body.includes(MINDROOM_TOOL_REF_ICON)) return false;
  let token = false;
  for (const line of body.split(/\r\n?|\n/)) {
    if (!line.trim()) continue;
    if (!token && isQuietToken(line)) token = true;
    else if (!parseToolRefText(line)) return false;
  }
  return token;
};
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

// The renderer (or thread warmup) owns hydration. Classify only the current complete revision.
const resolveQuietReply = (latest: Record<string, unknown>, room: Room) => {
  const source = latest.msgtype === 'm.file' ? getLongTextSource(latest) : undefined;
  const content = source ? getCachedLongTextContent(source, room.client) : latest;
  if (!content) return undefined;
  const { body, msgtype } = content;
  if (
    (msgtype === 'm.text' || msgtype === 'm.notice') &&
    typeof body === 'string' &&
    (isQuietToken(body) || isQuietWithMarkerLines(body)) &&
    !hasLongTextMetadata(content)
  )
    return content;
  return undefined;
};

// A sidecar's wrapper may veto folding, but cannot supply missing completion evidence.
const readQuietRun = (content: Record<string, unknown>, ts: number, requireFinish: boolean) => {
  const info = getAiRunInfo(content);
  const trace = getContentToolTraceEvents(content);
  if (
    isUserRelay(content) ||
    readAgentNotice(content, ts) ||
    info?.error ||
    info?.endedFor ||
    (info?.status ? !isFinishedAgentReply(content) : !hasSuccessfulStreamStatus(content)) ||
    (requireFinish && !info?.status && !readStreamStatus(content)) ||
    readReplyCompactions(content[LIVE_COMPACTIONS_KEY] ?? content[COMPACTIONS_CONTENT_KEY]).some(
      ({ status }) => status !== 'success'
    ) ||
    trace?.some((call) => call.is_error === true)
  )
    return undefined;
  return { trace };
};

export const readQuietReply = (event: MatrixEvent, context: QuietReplyContext) => {
  const candidate = readCandidate(event, context, (_, latest) =>
    resolveQuietReply(latest, context.room)
  );
  if (!candidate) return undefined;
  const { id, original, latest, content, edit } = candidate;
  const { body, formatted_body: html } = content;
  if (typeof body !== 'string') return undefined;
  const start = event.getTs();
  const exact = isQuietToken(body);
  if (isUserRelay(original) || (latest !== content && !readQuietRun(latest, start, false)))
    return undefined;
  const run = readQuietRun(content, start, true);
  if (!run) return undefined;
  if (!exact) {
    const markers = scanToolMarkerLines(
      body,
      typeof html === 'string' ? html : undefined,
      true,
      true
    );
    if (
      !markers ||
      markers.toolRefs.some(
        (marker) =>
          marker && (marker.pending || run.trace?.[marker.index - 1]?.tool_name !== marker.toolName)
      )
    )
      return undefined;
  }
  if (typeof html === 'string' && !isQuietToken(plainProse(parseHtmlToDom(html), !exact) ?? ''))
    return undefined;
  const finish = getReplyTiming(start, content, edit)?.endTs;
  const rawTrace = content[MINDROOM_TOOL_TRACE_KEY];
  const nativeThreadId = event.isRelation(RelationType.Thread) ? event.threadRootId : undefined;
  return {
    id,
    ...(nativeThreadId && nativeThreadId !== id && { nativeThreadId }),
    sender: event.getSender()!,
    content,
    outcome: 'no_report' as const,
    startedAt: finish === undefined ? undefined : start,
    endedAt: finish ?? start,
    truncated: isRecord(rawTrace) && rawTrace.content_truncated === true,
  };
};
