import {
  EventType,
  MsgType,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import parseHtml from 'html-dom-parser';
import { isTag, type ChildNode } from 'domhandler';
import { CALL_NOTES_KEY, CALL_ROW_KEY } from '../matrix/protocol/callRow';
import {
  CALL_TRANSCRIPT_KEY,
  EXTERNAL_CALL_TRANSCRIPT_HEADING,
  hasCallTranscriptNotes,
  readCallTranscript,
} from '../matrix/protocol/callTranscript';
import {
  WORKFLOW_QUESTION_CONTENT_KEY,
  WORKFLOW_RUN_CONTENT_KEY,
} from '../matrix/protocol/workflowRunContent';
import { CHAT_UI_ACTION_KEY } from '../matrix/protocol/chatUiProtocol';
import { MINDROOM_SECRET_REQUEST_KEY } from '../matrix/protocol/secretRequestPreview';
import { COMPACTION_NOTICE_CONTENT_KEY } from '../matrix/protocol/compactions';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../matrix/protocol/toolApproval';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { getEventAttachmentOwnerForEdit } from '../matrix/protocol/eventAttachments';
import {
  getCachedLongTextContent,
  getLongTextSource,
  hasLongTextMetadata,
  type LongTextSource,
} from '../matrix/protocol/longText';
import { walkMessageProse } from '../messages/agent-run/visibleMessageProse';
import { CANVAS_RESPONSE_KEY } from '../messages/canvas/canvasMessages';
import { withTextBodyHtmlFallback } from '../messages/content/textBodyHtmlFallback';
import { getFormattedMessageBody, getMediaCaption } from '../messages/content/bodyUrls';
import { PASTE_MARKER_ATTRIBUTE } from '../messages/pasteAttachments';
import { customHtmlSanitizerPolicy, nonTextTags } from '../rich-text/sanitize';
import { isRecord } from '../lib/isRecord';
import { matchesEnum } from '../lib/matchesEnum';
import { isJoined } from '../matrix/state/roomList';
import { isRoomArchived } from '../matrix/state/archivedRooms';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { getSyncedEdit } from '../matrix/client/syncedEdits';
import { getSerializedReplacementEvent, isEventOrderedAfter } from '../matrix/editEvent';
import {
  getLatestEdit,
  getLatestMessageContent,
  trimReplyFromBody,
  resolveMessageEdits,
} from '../matrix/room';
import { isUsableEdit } from '../matrix/protocol/untrustedContent';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import {
  getThreadSummaryEventInfo,
  isThreadSummaryContent,
} from '../matrix/protocol/threadSummary';
import { isAiRunStreaming } from '../matrix/protocol/aiRun';
import { readAgentNotice } from '../matrix/protocol/agentNotices';
import { isRenderableEvent } from '../event-store/timeline/roomTimelineEvents';
import { TEXT_MSGTYPES } from '../event-store/timeline/timelineRowTypes';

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

export const recallThreadRootId = (event?: MatrixEvent) => {
  const relation = event?.getRelation();
  return (
    event?.threadRootId ??
    (relation?.rel_type === RelationType.Thread ? relation.event_id : undefined)
  );
};

export const recallRoomVisible = (mx: MatrixClient, room: Room) =>
  !isClientDeactivated(mx) &&
  mx.getRoom(room.roomId) === room &&
  isJoined(room) &&
  !room.isSpaceRoom() &&
  !isRoomArchived(room.getAccountData('io.mindroom.archived')?.getContent()) &&
  !room.currentState.getStateEvents(EventType.RoomTombstone, '');

const visibleHtml = (nodes: readonly ChildNode[], tools: boolean) => {
  let text = '';
  walkMessageProse(nodes, tools, undefined, {
    text: (value) => {
      text += value;
    },
    element: ({ name, attribs, children: nodes }, context, children) => {
      if (
        nonTextTags.includes(name) ||
        name === 'template' ||
        customHtmlSanitizerPolicy.allowedTags.includes(name) ||
        PASTE_MARKER_ATTRIBUTE in attribs ||
        'hidden' in attribs ||
        'data-mx-spoiler' in attribs ||
        attribs['aria-hidden'] === 'true'
      )
        return;
      if (name === 'details' && !('open' in attribs)) {
        const summary = nodes.find((child) => isTag(child) && child.name === 'summary');
        text += summary ? ` ${visibleHtml([summary], tools)} ` : ' ';
        return;
      }
      const block = /^(p|div|li|h[1-6]|br|pre|tr|td|th|blockquote|details|summary)$/.test(name);
      if (block) text += ' ';
      children(context);
      if (block) text += ' ';
    },
  });
  return text;
};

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
  MINDROOM_SECRET_REQUEST_KEY,
  COMPACTION_NOTICE_CONTENT_KEY,
  CHAT_UI_ACTION_KEY,
  CANVAS_RESPONSE_KEY,
  MINDROOM_TOOL_APPROVAL_EVENT,
  CALL_ROW_KEY,
  WORKFLOW_RUN_CONTENT_KEY,
  WORKFLOW_QUESTION_CONTENT_KEY,
  'io.mindroom.handoff',
];
const proseMode = (content: Record<string, unknown>) => {
  if (hiddenKeys.some((key) => key in content)) return 'omit';
  if (CALL_NOTES_KEY in content) return 'notes';
  // Even the no-attachment fallback of an oversized voice writeback can lose its key.
  if (
    CALL_TRANSCRIPT_KEY in content ||
    (typeof content.body === 'string' &&
      /^📞 Voice call · \d+ min(?:\n|$)/.test(trimReplyFromBody(content.body)))
  )
    return 'omit';
  return 'ordinary';
};
type ProseMode = ReturnType<typeof proseMode>;
const compatible = (before: ProseMode, after: ProseMode) =>
  after !== 'omit' && (before === 'ordinary' || before === after);

/** Keyword snippets and both providers get only visible prose, never a hidden fallback. */
const visibleProse = (content: Record<string, unknown>, mode: ProseMode, fromAgent: boolean) => {
  if (mode === 'notes') {
    if (!hasCallTranscriptNotes(readCallTranscript(content))) return undefined;
    const html = getFormattedMessageBody(content);
    const dom = html ? parseHtml(html) : [];
    if (!dom.some(isTag)) return undefined;
    const text = clean(visibleHtml(dom, fromAgent));
    // A formatted copy of the external-call wire fallback is not formatted notes.
    return text.includes(EXTERNAL_CALL_TRANSCRIPT_HEADING) ? undefined : text;
  }
  const body = typeof content.body === 'string' ? trimReplyFromBody(content.body) : '';
  const display = fromAgent ? withTextBodyHtmlFallback({ ...content, body }, true) : content;
  const html = getFormattedMessageBody(display);
  return clean(html ? visibleHtml(parseHtml(html), fromAgent) : body);
};
const eligibleText = (content: Record<string, unknown>, ts: number) =>
  !isThreadSummaryContent(content) && !isAiRunStreaming(content) && !readAgentNotice(content, ts);
const textType = (content: Record<string, unknown>) =>
  typeof content.msgtype === 'string' && TEXT_MSGTYPES.has(content.msgtype);
const mediaCaption = (content: Record<string, unknown>) =>
  [MsgType.File, MsgType.Image, MsgType.Audio, MsgType.Video].some(
    (type) => type === content.msgtype
  )
    ? getMediaCaption(content)
    : undefined;

type RecallEditEvidence = { admitted: ReadonlySet<string>; redacted: ReadonlySet<string> };

const resolveRecallEdits = (
  room: Room,
  event: MatrixEvent,
  edits: MatrixEvent[],
  mx?: MatrixClient,
  evidence?: RecallEditEvidence
) => {
  const admitted = evidence?.admitted;
  const candidates = [
    ...edits,
    event.replacingEvent(),
    getSerializedReplacementEvent(event),
    mx ? getSyncedEdit(event.getId()!, mx) : undefined,
  ].filter((edit): edit is MatrixEvent => {
    const id = edit?.getId();
    return (
      !!edit &&
      !!id &&
      !edit.status &&
      !evidence?.redacted.has(id) &&
      !isKnownRedactedEventId(room, id) &&
      edit.getRoomId() === room.roomId
    );
  });
  const verified = admitted ? candidates.filter((edit) => admitted.has(edit.getId()!)) : candidates;
  const result = resolveMessageEdits(event, verified);
  const unverified = admitted
    ? candidates.filter(
        (edit) =>
          !admitted.has(edit.getId()!) &&
          !edit.isRedacted() &&
          edit.getStateKey() === undefined &&
          edit.getWireType() === event.getWireType() &&
          edit.getRelation()?.event_id === event.getId() &&
          edit.isRelation(RelationType.Replace) &&
          isUsableEdit(edit) &&
          isEventOrderedAfter(edit, event)
      )
    : [];
  // A winning edit whose prose is not available must not fall back to the old revision.
  const withheld = getLatestEdit(event, [...result.pending, ...unverified]);
  if (withheld && (!result.shown || isEventOrderedAfter(withheld, result.shown))) return undefined;
  return result;
};

export type RecallSidecarReader = (
  source: LongTextSource
) => Promise<Record<string, unknown> | undefined>;

export function projectRecallMessage(
  room: Room,
  event: MatrixEvent,
  edits: MatrixEvent[],
  ignored: Set<string>,
  mx?: MatrixClient
): RecallDocument | undefined;
export function projectRecallMessage(
  room: Room,
  event: MatrixEvent,
  edits: MatrixEvent[],
  ignored: Set<string>,
  mx: MatrixClient | undefined,
  readSidecar?: RecallSidecarReader,
  evidence?: RecallEditEvidence
): RecallDocument | Promise<RecallDocument | undefined> | undefined;
export function projectRecallMessage(
  room: Room,
  event: MatrixEvent,
  edits: MatrixEvent[],
  ignored: Set<string>,
  mx?: MatrixClient,
  readSidecar?: RecallSidecarReader,
  evidence?: RecallEditEvidence
): RecallDocument | Promise<RecallDocument | undefined> | undefined {
  if (!readable(event, room, ignored)) return undefined;
  const eventId = event.getId()!;
  const threadRootId = recallThreadRootId(event);
  const original = event.getOriginalContent<Record<string, unknown>>();
  const originalMode = proseMode(original);
  if (
    originalMode === 'omit' ||
    isThreadSummaryContent(original) ||
    readAgentNotice(original, event.getTs())
  )
    return undefined;
  const resolved = resolveRecallEdits(room, event, edits, mx, evidence);
  if (!resolved) return undefined;
  const { shown, content: effective } = resolved;
  if (!isRecord(effective) || !eligibleText(effective, event.getTs())) return undefined;
  const mode = proseMode(effective);
  if (!compatible(originalMode, mode)) return undefined;
  // A replacement must carry its own evidence, not inherit a notes marker from an older edit.
  if (shown && proseMode(getLatestMessageContent(event, shown)) !== mode) return undefined;
  const sidecar = getLongTextSource(effective);
  const previewMode = sidecar ? proseMode(sidecar.previewContent) : mode;
  if (previewMode === 'omit' || (!sidecar && hasLongTextMetadata(effective))) return undefined;
  if (!sidecar && !textType(effective) && !mediaCaption(effective)) return undefined;
  const fromAgent = isTrustedMindroomAgent(event.getSender(), mx?.getUserId(), room);
  const build = (hydrated?: Record<string, unknown>): RecallDocument | undefined => {
    // Preview HTML can be regenerated from fallback which carries transcripts only marked in JSON.
    if (sidecar && !hydrated) return undefined;
    const content = hydrated ?? effective;
    const hydratedMode = hydrated ? proseMode(hydrated) : mode;
    if (
      !compatible(mode, hydratedMode) ||
      !compatible(previewMode, hydratedMode) ||
      !eligibleText(content, event.getTs()) ||
      (hydrated && content.msgtype !== undefined && !textType(content))
    )
      return undefined;
    const text = visibleProse(content, hydratedMode, fromAgent);
    if (!text) return undefined;
    return {
      kind: 'message',
      roomId: room.roomId,
      eventId,
      threadRootId,
      sender: event.getSender()!,
      timestamp: event.getTs(),
      sourceIds: [eventId, ...(shown ? [shown.getId()!] : [])],
      revision: shown?.getId() ?? eventId,
      encrypted:
        room.hasEncryptionStateEvent() ||
        event.isEncrypted() ||
        !!shown?.isEncrypted() ||
        !!sidecar?.encryptedFile,
      text,
    };
  };
  if (!sidecar) return build();
  const cached = mx && getCachedLongTextContent(sidecar, mx);
  if (cached) return build(cached);
  const owner = getEventAttachmentOwnerForEdit(event, shown);
  return readSidecar && owner ? readSidecar({ ...sidecar, owner }).then(build) : undefined;
}

/** Rehydrate title evidence, rather than embedding the summary snapshot's potentially old text. */
export function projectRecallTitle(
  room: Room,
  root: MatrixEvent,
  notice: MatrixEvent,
  edits: MatrixEvent[],
  ignored: Set<string>,
  mx?: MatrixClient,
  evidence?: RecallEditEvidence
) {
  if (
    !readable(root, room, ignored) ||
    !readable(notice, room, ignored) ||
    proseMode(root.getOriginalContent()) === 'omit' ||
    proseMode(notice.getOriginalContent()) !== 'ordinary' ||
    !isThreadSummaryContent(notice.getOriginalContent())
  )
    return undefined;
  const resolved = resolveRecallEdits(room, notice, edits, mx, evidence);
  if (!resolved) return undefined;
  const { shown, content } = resolved;
  if (proseMode(content) !== 'ordinary' || !isThreadSummaryContent(content)) return undefined;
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
