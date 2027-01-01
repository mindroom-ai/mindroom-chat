import { useEffect, useMemo, useReducer } from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isEventOrderedAfter } from '../matrix/editEvent';
import { inSameDay } from '../lib/time';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { hasAgentMessageControls, readAgentNotice } from '../matrix/protocol/agentNotices';
import { compareThreadRenderOrder } from '../event-store/threads/threadRenderUtils';
import { getKnownThreadReplyCount } from '../event-store/threads/threadUtils';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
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
import { isThreadSummaryContent } from '../matrix/protocol/threadSummary';
import {
  getCachedTriggerWakeContent,
  isNonRoutinePrWake,
  isScheduleOrTriggerKind,
  routinePullRequest,
  SOURCE_KIND_KEY,
  type TriggerWakeInfo,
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
  isSelfRedactedAgentMessage,
  planFolds,
  type FoldedSilentRun,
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
  /** Threads keep attention-worthy wakes visible even when activity grouping is disabled. */
  thread?: boolean;
  completedWorkflowIds?: ReadonlySet<string>;
  /** Activity is planned before shelves and plugin groups; legacy quiet folds after them. */
  activityOnly?: boolean;
  claimedActivityIds?: ReadonlySet<string>;
  /** Room pins and the opening divider only constrain the activity disclosure. */
  activityPinnedIds?: ReadonlySet<string>;
  activityUnreadBoundary?: MatrixEvent;
  /** First SDK source event after a known history gap, not the projected Load older row. */
  activitySyncGap?: MatrixEvent;
};

type ActivityFold = {
  eventIds: readonly string[];
  count: number;
  prCount: number;
  lastTs: number;
};

export type QuietUpdatePlan = {
  quietFolds: readonly QuietUpdateFold[];
  activityFolds: readonly ActivityFold[];
  claimedWorkflowIds: ReadonlySet<string>;
  claimedActivityIds: ReadonlySet<string>;
};

export const EMPTY_QUIET_PLAN: QuietUpdatePlan = {
  quietFolds: [],
  activityFolds: [],
  claimedWorkflowIds: new Set(),
  claimedActivityIds: new Set(),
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

/** Classify source neighbors before any quiet rows are removed. A prompt adds no outcome. */
export const planQuietUpdates = (
  events: readonly MatrixEvent[],
  rules: QuietUpdateRules,
  config?: ClientConfig,
  roomAudits: readonly SilentRunFold[] = []
): QuietUpdatePlan => {
  const { room, completedWorkflowIds, activityPinnedIds, activityUnreadBoundary, activitySyncGap } =
    rules;
  const trusted = (sender: string | undefined) =>
    isTrustedMindroomAgent(sender, room.myUserId, room);
  const isThread = !!rules.thread || completedWorkflowIds !== undefined;
  const qualifiesEvent = (event: MatrixEvent) =>
    event.getRoomId() === room.roomId &&
    event.getType() === 'm.room.message' &&
    !event.status &&
    !event.isRedacted() &&
    trusted(event.getSender());
  const qualifiesContent = (
    event: MatrixEvent,
    mode: 'reply' | 'wake' | 'pr',
    content: Record<string, unknown>,
    preview?: Record<string, unknown>,
    wakeInfo?: TriggerWakeInfo
  ) => {
    const id = event.getId()!;
    const original = event.getOriginalContent<Record<string, unknown>>();
    if (content.msgtype !== 'm.text' && content.msgtype !== 'm.notice') return false;
    const ts = event.getTs();
    // A preview can veto the cached content, but cannot supply completion evidence.
    if (
      preview &&
      (!runAllowsQuiet(preview, ts, false) ||
        CHAT_UI_ACTION_KEY in preview ||
        RUN_ERROR_ACTION_KEY in preview)
    )
      return false;
    if (mode === 'reply') {
      if (!isQuietReply(content, ts)) return false;
    } else {
      // Other agent notices still take priority over a wake in the same selected content.
      const notice = readAgentNotice(content, ts);
      const wake = notice?.kind === 'trigger-wake' ? (wakeInfo ?? notice.wake) : undefined;
      if (
        getAiRunInfo(content) ||
        readOwnStreamStatus(content) ||
        (mode === 'pr'
          ? !routinePullRequest(wake)
          : notice
            ? !isWakeNotice(notice.kind)
            : !hasWakeSource(original))
      )
        return false;
      // Attention and incomplete metadata must not fall back to hiding in a legacy reply pair.
      if (mode === 'wake' && isThread && isNonRoutinePrWake(wake)) return false;
    }
    const revisions = preview ? [preview, content] : [content];
    return (
      event.getStateKey() === undefined &&
      !event.isThreadRoot &&
      !getKnownThreadReplyCount(event) &&
      !rules.pinnedIds?.has(id) &&
      !rules.protects(event, id) &&
      !hasLongTextMetadata(content) &&
      !revisions.some(
        (revision) =>
          runHasProblem(revision) ||
          hasAgentMessageControls(event.getType(), revision, original, isThread) ||
          isTurnCard(event, revision, config, room.myUserId, room)
      ) &&
      !(MINDROOM_SECRET_REQUEST_KEY in original) &&
      !isToolApprovalContent(event.getType(), original) &&
      ![original, ...revisions].some(
        (revision) => isRelay(revision) || isThreadSummaryContent(revision)
      )
    );
  };
  const qualifiedRow = (event: MatrixEvent, mode: 'reply' | 'wake' | 'pr' = 'reply') => {
    if (!qualifiesEvent(event)) return false;
    const id = event.getId()!;
    const set = rules.timelineSetFor(event);
    const edit = getEditedEvent(id, event, set);
    const latest = getLatestMessageContent(event, edit);
    const source = mode === 'reply' && latest.msgtype === 'm.file' && getLongTextSource(latest);
    const content =
      mode === 'pr'
        ? getCachedTriggerWakeContent(latest, room.client)
        : source
          ? getCachedLongTextContent(source, room.client)
          : latest;
    return (
      !!content &&
      !edit?.status &&
      qualifiesContent(event, mode, content, content !== latest ? latest : undefined) &&
      !getPendingEdits(id, event, set).some(
        (pending) => !edit || isEventOrderedAfter(pending, edit)
      )
    );
  };
  const quietAudit = ({ outcome, content, sender }: SilentRun) =>
    outcome === 'no_report' && !runHasProblem(content, true) && trusted(sender);
  // Legacy audit groups remain whole. Room groups have source rows; thread groups have one anchor.
  const auditRows = new Map<string, { count: number; target: string } | null>();
  const addAuditRows = ({ runs, eventIds }: SilentRunFold, projected: boolean) => {
    const eligible =
      runs.every((run) => quietAudit(run) && (!isThread || !isNonRoutinePrWake(run.wake?.info))) &&
      !eventIds.some((id) => rules.pinnedIds?.has(id));
    for (const { id, triggerEventId: target } of projected ? runs.slice(0, 1) : runs) {
      auditRows.set(id, eligible ? { count: projected ? runs.length : 1, target } : null);
    }
  };
  roomAudits.forEach((fold) => addAuditRows(fold, false));
  for (const { audit } of rules.audits?.breaks.values() ?? []) if (audit) addAuditRows(audit, true);
  const auditFor = (id: string) => rules.audits?.breaks.get(id)?.audit;
  const isSkipped = (event: MatrixEvent) =>
    !auditRows.has(event.getId()!) && rules.isSkipped(event);
  const claimedWorkflowIds = new Set<string>();
  const claimedActivityIds = new Set<string>();
  const activityPins = new Set([...(rules.pinnedIds ?? []), ...(activityPinnedIds ?? [])]);
  if (completedWorkflowIds) {
    for (const event of events) {
      const id = event.getId();
      const sender = event.getSender();
      // These hidden rows block adjacency themselves, rather than opening a new visible span.
      if (
        id &&
        !isRowlessTimelineEvent(event) &&
        isSkipped(event) &&
        (rules.protects(event, id) ||
          (event.isRedacted() || event.getType() === 'm.room.encrypted'
            ? !isSelfRedactedAgentMessage(event, room)
            : !sender || !trusted(sender) || room.client.isUserIgnored(sender)))
      )
        activityPins.add(id);
    }
  }
  const beforeOpeningUnread = (event: MatrixEvent) =>
    !!activityUnreadBoundary && compareThreadRenderOrder(event, activityUnreadBoundary) < 0;
  const beforeSyncGap = (event: MatrixEvent) =>
    !!activitySyncGap &&
    compareThreadRenderOrder(event, activitySyncGap, activitySyncGap.threadRootId) < 0;
  const activitySource = (event: MatrixEvent) =>
    auditFor(event.getId()!)?.runs[0]?.wake?.event ?? event;
  const isRoutinePr = (event: MatrixEvent, wake?: FoldedSilentRun['wake']) =>
    !activityPins.has(event.getId()!) &&
    (wake
      ? qualifiesEvent(event) &&
        qualifiesContent(event, 'pr', wake.content, wake.preview, wake.info)
      : qualifiedRow(event, 'pr'));
  let pairedReply: MatrixEvent | undefined;
  const activityFolds = completedWorkflowIds
    ? planFolds(
        events,
        {
          ...rules,
          pinnedIds: activityPins,
          isSkipped,
          // Compare source positions to the opening boundary, not projected audit IDs to candidates.
          contextFor: (event) => {
            const day = new Date(event.getTs()).setHours(0, 0, 0, 0);
            return `${day}:${beforeOpeningUnread(activitySource(event))}:${beforeSyncGap(event)}:${rules.contextFor?.(event) ?? ''}`;
          },
        },
        1,
        (event, next, lastBarrier) => {
          const id = event.getId()!;
          const ts = event.getTs();
          if (event === pairedReply) {
            pairedReply = undefined;
            return { prCount: 0, count: 0, ts };
          }
          if (!Number.isFinite(ts) || rules.protects(event, id)) return undefined;
          const audit = auditFor(id);
          if (audit) {
            const beforeGap = beforeSyncGap(event);
            if (
              audit.spansHiddenRows ||
              beforeSyncGap(audit.lastEvent) !== beforeGap ||
              audit.spanIds.some(
                (member) => activityPins.has(member) || rules.protects(event, member)
              )
            )
              return undefined;
            for (const run of audit.runs) {
              const wake = run.wake;
              if (!wake) return undefined;
              const source = wake.event;
              if (
                !quietAudit(run) ||
                !isRoutinePr(source, wake) ||
                beforeSyncGap(source) !== beforeGap ||
                // A late result must not fold across conversation after its original wake.
                (lastBarrier &&
                  compareThreadRenderOrder(source, lastBarrier, source.threadRootId) < 0) ||
                !inSameDay(event.getTs(), run.endedAt) ||
                !inSameDay(event.getTs(), source.getTs()) ||
                beforeOpeningUnread(source) !== beforeOpeningUnread(activitySource(event))
              )
                return undefined;
            }
            return { prCount: audit.runs.length, count: audit.runs.length, ts };
          }
          if (completedWorkflowIds.has(id)) return { prCount: 0, count: 1, ts };
          if (!isRoutinePr(event)) return undefined;
          if (next && replyTarget(next) === id && qualifiedRow(next)) pairedReply = next;
          return { prCount: 1, count: 1, ts };
        }
      ).flatMap(({ eventIds, values }): ActivityFold[] => {
        const count = values.reduce((n, row) => n + row.count, 0);
        const prCount = values.reduce((n, row) => n + row.prCount, 0);
        if (!prCount || count < 2) return [];
        let lastTs = values.at(-1)!.ts;
        const sources: string[] = [];
        const rows = eventIds.flatMap((id) => {
          if (completedWorkflowIds.has(id)) claimedWorkflowIds.add(id);
          const audit = auditFor(id);
          if (!audit) return [id];
          for (const run of audit.runs) {
            sources.push(run.triggerEventId);
            lastTs = Math.max(lastTs, run.endedAt);
          }
          return audit.eventIds;
        });
        const members = [...new Set([...rows, ...sources])];
        for (const id of members) claimedActivityIds.add(id);
        return [{ eventIds: members, count, prCount, lastTs }];
      })
    : EMPTY_QUIET_PLAN.activityFolds;
  if (rules.activityOnly)
    return { quietFolds: [], activityFolds, claimedWorkflowIds, claimedActivityIds };
  const claimed = rules.claimedActivityIds ?? claimedActivityIds;
  const read = (event: MatrixEvent) => {
    if (event.getRoomId() !== room.roomId || claimed.has(event.getId()!)) return undefined;
    const audit = auditRows.get(event.getId()!);
    if (audit === null) return undefined;
    if (audit) return { event, count: audit.count, unread: false };
    if (qualifiedRow(event)) return { event, count: 1, unread: true };
    return undefined;
  };
  const quietFolds = planFolds(
    events,
    {
      ...rules,
      isSkipped: (event) => !claimed.has(event.getId()!) && isSkipped(event),
    },
    1,
    (event, next) => {
      if (claimed.has(event.getId()!)) return undefined;
      const outcome = read(event);
      if (outcome) return outcome;
      // A wake contributes no outcome and may only precede the result that explicitly names it.
      const target = next && (auditRows.get(next.getId()!)?.target ?? replyTarget(next));
      return next && target === event.getId() && qualifiedRow(event, 'wake') && read(next)
        ? { event, count: 0, unread: true }
        : undefined;
    }
  ).flatMap(({ values, ...span }): QuietUpdateFold[] => {
    const unreadEventId = values.findLast(({ unread }) => unread)?.event.getId();
    if (!unreadEventId) return []; // Audit-only runs belong to the legacy audit disclosure.
    const count = values.reduce((sum, row) => sum + row.count, 0);
    return [{ ...span, count, lastTs: values.at(-1)!.event.getTs(), unreadEventId }];
  });
  return { quietFolds, activityFolds, claimedWorkflowIds, claimedActivityIds };
};

/** Closed rows are not mounted, so row-local repaint listeners cannot observe their later edits. */
export const useQuietUpdatePlanner = (
  events: readonly MatrixEvent[],
  mx: MatrixClient | undefined,
  room: Room | undefined,
  watchesActivity: boolean
) => {
  const config = usePluginClientConfig();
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
    return (rules: QuietUpdateRules, roomAudits?: readonly SilentRunFold[]) =>
      planQuietUpdates(events, rules, config, roomAudits);
  }, [config, events, revision, trustVersion]);
};

export const useQuietUpdates = (
  events: readonly MatrixEvent[],
  mx: MatrixClient | undefined,
  rules?: QuietUpdateRules,
  roomAudits?: readonly SilentRunFold[]
) => {
  const plan = useQuietUpdatePlanner(events, mx, rules?.room, !!rules?.completedWorkflowIds);
  return useMemo(
    () => (rules ? plan(rules, roomAudits) : EMPTY_QUIET_PLAN),
    [plan, roomAudits, rules]
  );
};
