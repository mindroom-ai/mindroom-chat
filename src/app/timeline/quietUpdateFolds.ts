import { useEffect, useMemo, useReducer } from 'react';
import {
  MatrixEventEvent,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isRecord } from '../lib/isRecord';
import { isEventOrderedAfter } from '../matrix/editEvent';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { readAgentNotice } from '../matrix/protocol/agentNotices';
import { getKnownThreadReplyCount } from '../event-store/threads/threadUtils';
import type { ClientConfig } from '../config/useClientConfig';
import { usePluginClientConfig } from '../plugins/pluginConfig';
import { isTurnCard } from './threadTurnFolds';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import {
  getAiRunInfo,
  isFinishedAgentReply,
  readOwnStreamStatus,
  SUCCESSFUL_STREAM_STATUSES,
} from '../matrix/protocol/aiRun';
import { COMPACTIONS_CONTENT_KEY, readReplyCompactions } from '../matrix/protocol/compactions';
import { BORROWED_AI_RUN_KEY } from '../matrix/protocol/editMetadata';
import { readInteractiveQuestion } from '../matrix/protocol/interactiveQuestion';
import { hasLongTextMetadata } from '../matrix/protocol/longText';
import { ORIGINAL_SENDER_KEY } from '../matrix/protocol/originalSender';
import { MINDROOM_SECRET_REQUEST_KEY } from '../matrix/protocol/secretRequest';
import { readSilentRun } from '../matrix/protocol/silentScheduleRun';
import { isToolApprovalContent } from '../matrix/protocol/toolApproval';
import { getContentToolTraceEvents } from '../matrix/protocol/toolTrace';
import { HOOK_SOURCE_KEY } from '../matrix/protocol/todoPoke';
import { parseWorkflowRunQuestion } from '../matrix/protocol/workflowRunContent';
import { isThreadSummaryContent } from '../matrix/protocol/threadSummary';
import { SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import {
  getEditedEvent,
  getLatestMessageContent,
  getPendingEdits,
  trimReplyFromBody,
} from '../matrix/room';
import { MINDROOM_TOOL_REF_HTML_REG_G } from '../messages/html/blocks';
import { getFormattedMessageBody } from '../messages/content/bodyUrls';
import { scanToolMarkerLines, stripToolMarkerLines } from '../messages/messageCopyText';
import { planFolds, type FoldSpan, type MembershipFoldView } from './membershipFolds';

export type QuietUpdateFold = FoldSpan & {
  count: number;
  lastTs: number;
};
export type QuietUpdateRules = Parameters<typeof planFolds>[1] & {
  room: Room;
  timelineSetFor: (event: MatrixEvent) => EventTimelineSet;
  protects?: (event: MatrixEvent, id: string) => boolean;
  /** A thread may already have projected adjacent detached audits to one legacy audit row. */
  audits?: MembershipFoldView;
};

const isScheduleOrTriggerKind = (kind: unknown) =>
  typeof kind === 'string' &&
  /^(scheduled|silent_scheduled|external_trigger|reactive_trigger)$/.test(kind);

const isRelay = (content: Record<string, unknown>) => {
  const kind = content[SOURCE_KIND_KEY];
  if (kind === 'trusted_internal_relay') return true;
  // For schedules and triggers, original_sender names the owner, not a relayed human author.
  if (!(ORIGINAL_SENDER_KEY in content) || isScheduleOrTriggerKind(kind)) return false;
  // Hook dispatches include authorized automation (todo pokes) and current or historical Slack relays.
  const source = content[HOOK_SOURCE_KEY];
  return (
    kind !== 'hook_dispatch' || (typeof source === 'string' && /^slack(?:-watch)?\//.test(source))
  );
};
const isAutomatedWake = (content: Record<string, unknown>, kind: unknown, ts: number) => {
  const notice = readAgentNotice(content, ts);
  return (
    !getAiRunInfo(content) &&
    !readOwnStreamStatus(content) &&
    (notice
      ? notice.kind === 'todo-poke' || notice.kind === 'trigger-wake'
      : isScheduleOrTriggerKind(kind) || kind === 'hook' || kind === 'hook_dispatch')
  );
};

const runHasProblem = (content: Record<string, unknown>) =>
  getContentToolTraceEvents(content)?.some(
    (call) =>
      call.is_error === true || call.type === 'tool_call_started' || !!call.background_job_id
  ) ||
  readReplyCompactions(content[COMPACTIONS_CONTENT_KEY]).some(({ status }) => status !== 'success');

// Only plain block wrappers and matched tool markers may surround the token in HTML.
const BLOCK_WRAPPER = /<\/?(?:p|div|br)\s*\/?>/gi;
const isToken = (text: string) => /^NO_REPLY$/i.test(text.trim());
const isQuietReply = (content: Record<string, unknown>, ts: number): boolean => {
  const { body } = content;
  if (typeof body !== 'string' || !/NO_REPLY/i.test(body)) return false;
  const info = getAiRunInfo(content);
  const stream = readOwnStreamStatus(content);
  const finished = isFinishedAgentReply(content);
  const notice = readAgentNotice(content, ts);
  if (
    info?.error ||
    info?.endedFor ||
    (info?.status && !finished) ||
    !(stream
      ? SUCCESSFUL_STREAM_STATUSES.has(stream)
      : content[BORROWED_AI_RUN_KEY] !== true && finished) ||
    (notice && notice.kind !== 'trigger-wake')
  )
    return false;
  const text = trimReplyFromBody(body);
  const html = getFormattedMessageBody(content)?.replace(/^\s*<mx-reply>[\s\S]*?<\/mx-reply>/i, '');
  if (isToken(text)) return html === undefined || isToken(html.replace(BLOCK_WRAPPER, ' '));
  const markers = scanToolMarkerLines(text, html, true, true);
  if (!markers || !isToken(stripToolMarkerLines(markers))) return false;
  const trace = getContentToolTraceEvents(content);
  return (
    !markers.toolRefs.some(
      (marker) =>
        marker && (marker.pending || trace?.[marker.index - 1]?.tool_name !== marker.toolName)
    ) &&
    (html === undefined ||
      isToken(html.replace(MINDROOM_TOOL_REF_HTML_REG_G, '').replace(BLOCK_WRAPPER, ' ')))
  );
};

const replyTarget = (event: MatrixEvent) => {
  const relation: unknown =
    event.getWireContent?.()?.['m.relates_to'] ?? event.getOriginalContent?.()?.['m.relates_to'];
  if (!isRecord(relation) || relation.is_falling_back) return undefined;
  const id = (value: unknown) =>
    isRecord(value) && typeof value.event_id === 'string' ? value.event_id : undefined;
  const quoted = id(relation['m.in_reply_to']);
  const unquoted = id(relation['io.mindroom.in_reply_to']);
  return quoted && unquoted && quoted !== unquoted ? undefined : (quoted ?? unquoted);
};

/** Classify source neighbors before any quiet rows are removed. A prompt adds no outcome. */
const planQuietUpdates = (
  events: readonly MatrixEvent[],
  rules: QuietUpdateRules,
  config?: ClientConfig
) => {
  const { room } = rules;
  const isSkipped = (event: MatrixEvent) =>
    !rules.audits?.breaks.has(event.getId() ?? '') && rules.isSkipped(event);
  const trusted = (event: MatrixEvent) =>
    isTrustedMindroomAgent(event.getSender(), room.myUserId, room);
  const qualifies = (event: MatrixEvent, wake = false) => {
    if (
      event.getRoomId() !== room.roomId ||
      event.getType() !== 'm.room.message' ||
      event.status ||
      event.isRedacted() ||
      !trusted(event)
    )
      return false;
    const id = event.getId()!;
    const original = event.getOriginalContent<Record<string, unknown>>();
    const set = rules.timelineSetFor(event);
    const edit = getEditedEvent(id, event, set);
    const content = getLatestMessageContent(event, edit);
    if (edit?.status || (content.msgtype !== 'm.text' && content.msgtype !== 'm.notice'))
      return false;
    const ts = event.getTs();
    if (
      !(wake ? isAutomatedWake(content, original[SOURCE_KIND_KEY], ts) : isQuietReply(content, ts))
    )
      return false;

    return (
      event.getStateKey() === undefined &&
      !event.isThreadRoot &&
      !(getKnownThreadReplyCount(event) || room.getThread(id)?.length) &&
      !rules.protects?.(event, id) &&
      !hasLongTextMetadata(content) &&
      !runHasProblem(content) &&
      !readInteractiveQuestion(content, original) &&
      ![original, content].some(
        (revision) =>
          isRelay(revision) ||
          MINDROOM_SECRET_REQUEST_KEY in revision ||
          isToolApprovalContent(event.getType(), revision) ||
          isThreadSummaryContent(revision)
      ) &&
      !parseWorkflowRunQuestion(content) &&
      !isTurnCard(event, content, config, room.myUserId, room) &&
      !getPendingEdits(id, event, set).some(
        (pending) => !edit || isEventOrderedAfter(pending, edit)
      )
    );
  };
  const auditsAt = (event: MatrixEvent) => {
    const projected = rules.audits?.breaks.get(event.getId()!)?.fold;
    if (projected && 'runs' in projected) return projected.runs;
    const audit = readSilentRun(event);
    return audit && [audit];
  };
  const readOutcome = (event: MatrixEvent) => {
    if (event.getRoomId() !== room.roomId) return undefined;
    const audits = auditsAt(event);
    if (!audits) return qualifies(event) ? { outcome: 1, audit: false } : undefined;
    return audits.every(
      ({ outcome, content, sender }) =>
        outcome === 'no_report' &&
        !runHasProblem(content) &&
        isTrustedMindroomAgent(sender, room.myUserId, room)
    )
      ? { outcome: audits.length, audit: true }
      : undefined;
  };
  return planFolds(events, { ...rules, isSkipped }, 1, (event, next) => {
    const outcome = readOutcome(event);
    if (outcome !== undefined) return { event, ...outcome };
    // A wake contributes no outcome and may only precede the result that explicitly names it.
    if (
      next &&
      (auditsAt(next)?.[0]?.triggerEventId ?? replyTarget(next)) === event.getId() &&
      qualifies(event, true) &&
      readOutcome(next) !== undefined
    )
      return { event, outcome: 0, audit: false };
    return undefined;
  }).flatMap(({ values, ...span }): QuietUpdateFold[] => {
    // Audit-only runs still belong to the existing audit projection.
    if (values.every(({ audit }) => audit)) return [];
    const count = values.reduce((sum, { outcome }) => sum + outcome, 0);
    return [{ ...span, count, lastTs: values.at(-1)!.event.getTs() }];
  });
};

/** Closed rows are not mounted, so row-local repaint listeners cannot observe their later edits. */
export const useQuietUpdates = (
  events: readonly MatrixEvent[],
  mx: MatrixClient | undefined,
  rules?: QuietUpdateRules
) => {
  const config = usePluginClientConfig();
  const room = rules?.room;
  const trustVersion = useAgentTrustVersion(room?.roomId);
  const [revision, repaint] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!room || !mx) return undefined;
    const change = (event: MatrixEvent) => {
      if (event.getRoomId() === room.roomId) repaint();
    };
    const signals = [MatrixEventEvent.Decrypted, MatrixEventEvent.Replaced] as const;
    signals.forEach((signal) => mx.on(signal, change));
    return () => signals.forEach((signal) => mx.removeListener(signal, change));
  }, [mx, room]);
  return useMemo(() => {
    void [revision, trustVersion];
    return rules ? planQuietUpdates(events, rules, config) : [];
  }, [config, events, revision, rules, trustVersion]);
};
