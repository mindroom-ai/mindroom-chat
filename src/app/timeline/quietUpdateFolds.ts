import { useEffect, useMemo, useReducer } from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { inSameDay } from '../lib/time';
import type { WorkflowRunShelfPlan } from '../messages/workflow-run/workflowRunShelves';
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
  RUN_ERROR_ACTION_KEY,
  SUCCESSFUL_STREAM_STATUSES,
} from '../matrix/protocol/aiRun';
import { CHAT_UI_ACTION_KEY } from '../matrix/protocol/chatUiProtocol';
import { COMPACTIONS_CONTENT_KEY, readReplyCompactions } from '../matrix/protocol/compactions';
import { BORROWED_AI_RUN_KEY } from '../matrix/protocol/editMetadata';
import { readExplicitReplyEventId } from '../matrix/protocol/explicitReply';
import { readInteractiveQuestion } from '../matrix/protocol/interactiveQuestion';
import {
  getCachedLongTextContent,
  getLongTextSource,
  hasLongTextMetadata,
  subscribeLongTextHydration,
} from '../matrix/protocol/longText';
import { ORIGINAL_SENDER_KEY } from '../matrix/protocol/originalSender';
import { MINDROOM_SECRET_REQUEST_KEY } from '../matrix/protocol/secretRequest';
import type { SilentRun } from '../matrix/protocol/silentScheduleRun';
import { isToolApprovalContent } from '../matrix/protocol/toolApproval';
import { getContentToolTraceEvents, resolveAuditToolCalls } from '../matrix/protocol/toolTrace';
import { HOOK_SOURCE_KEY } from '../matrix/protocol/todoPoke';
import { parseWorkflowRunQuestion } from '../matrix/protocol/workflowRunContent';
import { isThreadSummaryContent } from '../matrix/protocol/threadSummary';
import {
  classifyPullRequestWake,
  isScheduleOrTriggerKind,
  SOURCE_KIND_KEY,
} from '../matrix/protocol/triggerWake';
import {
  getEditedEvent,
  getLatestMessageContent,
  getPendingEdits,
  trimReplyFromBody,
} from '../matrix/room';
import { MINDROOM_TOOL_REF_HTML_REG_G } from '../messages/html/blocks';
import { getFormattedMessageBody } from '../messages/content/bodyUrls';
import { scanToolMarkerLines, stripToolMarkerLines } from '../messages/messageCopyText';
import {
  planFolds,
  type FoldRules,
  type MembershipFoldView,
  type QuietUpdateFold,
  type SilentRunFold,
} from './membershipFolds';

export type QuietUpdateRules = FoldRules & {
  room: Room;
  timelineSetFor: (event: MatrixEvent) => EventTimelineSet;
  protects: (event: MatrixEvent, id: string) => boolean;
  /** A thread may already have projected adjacent detached audits to one legacy audit row. */
  audits?: MembershipFoldView;
  activity?: {
    workflows: WorkflowRunShelfPlan;
    splitBefore: ((previousId: string, id: string) => boolean) | undefined;
  };
};

const hasWakeSource = (content: Record<string, unknown>) => {
  const kind = content[SOURCE_KIND_KEY];
  // For these sources, original_sender authorizes a wake; it does not attribute a human relay.
  if (isScheduleOrTriggerKind(kind)) return true;
  const hook = content[HOOK_SOURCE_KEY];
  if (kind !== 'hook_dispatch' || typeof hook !== 'string') return false;
  const separator = hook.indexOf(':');
  return hook === 'todo_poke' || (separator > 0 && hook.slice(separator + 1) === 'bot:ready');
};
const isRelay = (content: Record<string, unknown>) =>
  content[SOURCE_KIND_KEY] === 'trusted_internal_relay' ||
  (ORIGINAL_SENDER_KEY in content && !hasWakeSource(content));

const isWakeNotice = (kind: string | undefined) => kind === 'todo-poke' || kind === 'trigger-wake';

const runHasProblem = (content: Record<string, unknown>, isAudit = false) => {
  const calls = getContentToolTraceEvents(content) ?? [];
  return (
    calls.some((call) => call.is_error === true || !!call.background_job_id) ||
    (isAudit ? resolveAuditToolCalls(content, calls) : calls).some(
      (call) => call?.type === 'tool_call_started'
    ) ||
    readReplyCompactions(content[COMPACTIONS_CONTENT_KEY]).some(
      ({ status }) => status !== 'success'
    )
  );
};

const runAllowsQuiet = (content: Record<string, unknown>, ts: number, requireFinish = true) => {
  const info = getAiRunInfo(content);
  const stream = readOwnStreamStatus(content);
  const finished = isFinishedAgentReply(content);
  const notice = readAgentNotice(content, ts);
  return (
    !info?.error &&
    !info?.endedFor &&
    (!info?.status || finished) &&
    (stream
      ? SUCCESSFUL_STREAM_STATUSES.has(stream)
      : !requireFinish || (content[BORROWED_AI_RUN_KEY] !== true && finished)) &&
    (!notice || notice.kind === 'trigger-wake')
  );
};

// Only plain block wrappers and matched tool markers may surround the token in HTML.
const BLOCK_WRAPPER = /<\/?(?:p|div|br)\s*\/?>/gi;
const isToken = (text: string) => /^NO_REPLY$/i.test(text.trim());
const isQuietReply = (content: Record<string, unknown>, ts: number): boolean => {
  const { body } = content;
  if (typeof body !== 'string' || !/NO_REPLY/i.test(body) || !runAllowsQuiet(content, ts))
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

const replyTarget = (event: MatrixEvent) =>
  readExplicitReplyEventId(
    event.getWireContent?.()?.['m.relates_to'] ?? event.getOriginalContent?.()?.['m.relates_to']
  );

type UpdateRow = {
  event: MatrixEvent;
  count: number;
  unread: boolean;
  activity?: 'pr' | 'workflow' | 'reply';
};

/** Classify neighboring rendered rows before any quiet rows are removed. */
const planQuietUpdates = (
  events: readonly MatrixEvent[],
  rules: QuietUpdateRules,
  config: ClientConfig | undefined,
  roomAudits: readonly SilentRunFold[]
) => {
  const { room, activity } = rules;
  const trusted = (sender: string | undefined) =>
    isTrustedMindroomAgent(sender, room.myUserId, room);
  const qualify = (event: MatrixEvent, wake = false) => {
    if (
      event.getRoomId() !== room.roomId ||
      event.getType() !== 'm.room.message' ||
      event.status ||
      event.isRedacted() ||
      !trusted(event.getSender())
    )
      return false;
    const id = event.getId()!;
    const original = event.getOriginalContent<Record<string, unknown>>();
    const set = rules.timelineSetFor(event);
    const edit = getEditedEvent(id, event, set);
    const latest = getLatestMessageContent(event, edit);
    const source = !wake && latest.msgtype === 'm.file' && getLongTextSource(latest);
    const content = source ? getCachedLongTextContent(source, room.client) : latest;
    if (
      edit?.status ||
      !content ||
      (content.msgtype !== 'm.text' && content.msgtype !== 'm.notice')
    )
      return false;
    const ts = event.getTs();
    // A preview can veto the cached reply, but cannot supply completion evidence.
    if (
      source &&
      (!runAllowsQuiet(latest, ts, false) ||
        CHAT_UI_ACTION_KEY in latest ||
        RUN_ERROR_ACTION_KEY in latest)
    )
      return false;
    const pr = activity && !source && classifyPullRequestWake(content);
    if (pr && (wake || pr === 'non-routine')) return false;
    if (wake || pr) {
      const notice = readAgentNotice(content, ts);
      if (
        getAiRunInfo(content) ||
        readOwnStreamStatus(content) ||
        (notice ? !isWakeNotice(notice.kind) : !hasWakeSource(original))
      )
        return false;
    } else if (!isQuietReply(content, ts)) return false;

    const revisions = source ? [latest, content] : [content];
    const eligible =
      event.getStateKey() === undefined &&
      !event.isThreadRoot &&
      !getKnownThreadReplyCount(event) &&
      !rules.protects(event, id) &&
      !hasLongTextMetadata(content) &&
      !revisions.some(
        (revision) =>
          runHasProblem(revision) ||
          readInteractiveQuestion(revision, original) ||
          parseWorkflowRunQuestion(revision) ||
          isTurnCard(event, revision, config, room.myUserId, room)
      ) &&
      ![original, ...revisions].some(
        (revision) =>
          isRelay(revision) ||
          MINDROOM_SECRET_REQUEST_KEY in revision ||
          isToolApprovalContent(event.getType(), revision) ||
          isThreadSummaryContent(revision)
      ) &&
      !getPendingEdits(id, event, set).some(
        (pending) => !edit || isEventOrderedAfter(pending, edit)
      );
    return eligible && (pr ? 'pr' : 'quiet');
  };
  const quietAudit = ({ outcome, content, sender }: SilentRun) =>
    outcome === 'no_report' && !runHasProblem(content, true) && trusted(sender);
  // Legacy audit groups remain whole. Room groups have source rows; thread groups have one anchor.
  const auditRows = new Map<string, { count: number; target: string } | null>();
  const addAuditRows = ({ runs, eventIds }: SilentRunFold, projected: boolean) => {
    const eligible = runs.every(quietAudit) && !eventIds.some((id) => rules.pinnedIds?.has(id));
    for (const { id, triggerEventId: target } of projected ? runs.slice(0, 1) : runs) {
      auditRows.set(id, eligible ? { count: projected ? runs.length : 1, target } : null);
    }
  };
  roomAudits.forEach((fold) => addAuditRows(fold, false));
  for (const { audit } of rules.audits?.breaks.values() ?? []) if (audit) addAuditRows(audit, true);
  const isSkipped = (event: MatrixEvent) =>
    !auditRows.has(event.getId()!) && rules.isSkipped(event);
  let pairedReply: MatrixEvent | undefined;
  const joinsActivity = (previous: MatrixEvent, next: MatrixEvent) =>
    inSameDay(previous.getTs(), next.getTs()) &&
    !activity?.splitBefore?.(previous.getId()!, next.getId()!);
  const read = (event: MatrixEvent, next?: MatrixEvent): UpdateRow | undefined => {
    if (event.getRoomId() !== room.roomId) return undefined;
    const audit = auditRows.get(event.getId()!);
    if (audit === null) return undefined;
    if (audit) return { event, count: audit.count, unread: false };
    if (event === pairedReply) {
      pairedReply = undefined;
      return { event, count: 0, unread: true, activity: 'reply' };
    }
    const id = event.getId()!;
    const workflows = activity?.workflows;
    const shelf = workflows?.byAnchor.get(id);
    const completed =
      shelf?.summary.counts.completed ?? Number(workflows?.completedSingleIds.has(id) ?? false);
    if (shelf || completed) {
      if (
        completed === (shelf?.members.length ?? 1) &&
        !event.status &&
        !event.isRedacted() &&
        !rules.protects(event, id)
      )
        return { event, count: completed, unread: true, activity: 'workflow' };
      return undefined;
    }
    const kind = qualify(event);
    if (kind === 'pr') {
      if (
        next &&
        joinsActivity(event, next) &&
        replyTarget(next) === id &&
        qualify(next) === 'quiet'
      )
        pairedReply = next;
      return { event, count: 1, unread: true, activity: 'pr' };
    }
    if (kind) return { event, count: 1, unread: true };
    // A legacy wake contributes no outcome and may only precede the quiet result that names it.
    const nextAudit = next && auditRows.get(next.getId()!);
    const target = next && (nextAudit?.target ?? replyTarget(next));
    return next && target === id && qualify(event, true) && (nextAudit || qualify(next) === 'quiet')
      ? { event, count: 0, unread: true }
      : undefined;
  };
  return planFolds(events, { ...rules, isSkipped }, 1, read, (previous, next) =>
    previous.activity || next.activity
      ? !!previous.activity && !!next.activity && joinsActivity(previous.event, next.event)
      : true
  ).flatMap(({ values, ...span }): QuietUpdateFold[] => {
    const unreadEventId = values.findLast(({ unread }) => unread)?.event.getId();
    if (!unreadEventId) return []; // Audit-only runs belong to the legacy audit disclosure.
    const count = values.reduce((sum, row) => sum + row.count, 0);
    const lastTs = values.at(-1)!.event.getTs();
    if (!values[0]?.activity) return [{ ...span, count, lastTs, unreadEventId }];
    const prUpdates = values.filter((row) => row.activity === 'pr').length;
    return prUpdates && count >= 2
      ? [
          {
            ...span,
            count,
            lastTs,
            unreadEventId,
            activity: { prUpdates, workflows: count - prUpdates },
          },
        ]
      : [];
  });
};

/** Closed rows are not mounted, so row-local repaint listeners cannot observe their later edits. */
export const useQuietUpdates = (
  events: readonly MatrixEvent[],
  mx: MatrixClient | undefined,
  rules?: QuietUpdateRules,
  roomAudits?: readonly SilentRunFold[]
) => {
  const config = usePluginClientConfig();
  const room = rules?.room;
  const watchesActivity = !!rules?.activity;
  const trustVersion = useAgentTrustVersion(room?.roomId);
  const [revision, repaint] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!room || !mx) return undefined;
    const change = (event: MatrixEvent) => {
      if (event.getRoomId() === room.roomId) repaint();
    };
    const signals = [MatrixEventEvent.Decrypted, MatrixEventEvent.Replaced] as const;
    signals.forEach((signal) => mx.on(signal, change));
    if (watchesActivity) room.on(RoomEvent.Redaction, repaint);
    const unsubscribeHydration = subscribeLongTextHydration(mx, repaint);
    return () => {
      unsubscribeHydration();
      if (watchesActivity) room.removeListener(RoomEvent.Redaction, repaint);
      signals.forEach((signal) => mx.removeListener(signal, change));
    };
  }, [mx, room, watchesActivity]);
  return useMemo(() => {
    void [revision, trustVersion];
    return rules ? planQuietUpdates(events, rules, config, roomAudits ?? []) : [];
  }, [config, events, revision, roomAudits, rules, trustVersion]);
};
