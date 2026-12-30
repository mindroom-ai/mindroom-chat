import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import dayjs from 'dayjs';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { formatWorkDuration, timeHourMinute, today, yesterday } from '../lib/time';
import { localDigits } from '../lib/localDigits';
import { getMxIdLocalPart } from '../matrix/matrix';
import { AGENT_USERNAME_PREFIX } from '../matrix/protocol/agentIdentity';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { getAiRunInfo } from '../matrix/protocol/aiRun';
import { SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import { getAiRunCompactModelLabel } from '../matrix/protocol/aiRunModelLabel';
import { useMatrixClient, useOptionalMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoomOptionally } from '../matrix/hooks/useRoom';
import { trimReplyFromBody } from '../matrix/room';
import { getFormattedMessageBody } from '../messages/content/bodyUrls';
import { RenderBody } from '../messages/content/RenderBody';
import { useInlineMedia } from '../messages/content/useInlineMedia';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from '../messages/html/react-custom-html-parser';
import { Time } from '../messages/Time';
import { TodoPokeMarker } from '../messages/TodoPokeMarker';
import { TriggerWakeDetails, triggerWakeNameKey } from '../messages/TriggerWakeMarker';
import { settingsAtom } from '../preferences/settings';
import { useHour24Clock } from '../preferences/useHour24Clock';
import { useSettingValue } from '../preferences/useSettingValue';
import { revealDirectionControls } from '../ui/directional';
import type { FoldedWake } from './quietReply';
import type { FoldedSilentRun } from './membershipFolds';
import {
  getContentToolTraceEvents,
  isToolTraceV2,
  toolEndedAt,
  toolStartedAt,
  toolTraceCallId,
  type ToolTraceEvent,
} from '../matrix/protocol/toolTrace';
import { isToolHandoff } from '../matrix/protocol/toolHandoff';
import { formatCostUsd, getAiRunTokenParts } from '../messages/agent-run/aiRunDisplay';
import { ToolCallMessageContext } from '../messages/agent-run/toolCallStatus';
import {
  extractPrimaryArg,
  extractStepDetail,
  LiveStepRow,
  normalizeToolOutput,
  StepCopyButton,
  type StepState,
} from '../messages/agent-run/LiveStepRow';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../ui/manualExpansionState';
import { TimelineDisclosure } from './TimelineDisclosure';
import * as css from './SilentRunAuditCard.css';

const KEY = 'mindroomUi.messages.silentRun';
const DEFAULT_RUNS = 10;
// Reasoning pulls in the full rich-text renderer; load it only when quiet work is opened.
const ReplyReasoning = lazy(async () => ({
  default: (await import('../messages/agent-run/Reasoning')).ReplyReasoning,
}));
const isTriggerCheck = ({ content, wake, taskId }: FoldedSilentRun) => {
  const source = content[SOURCE_KIND_KEY];
  return (
    taskId === undefined ||
    source === 'reactive_trigger' ||
    source === 'external_trigger' ||
    (source === undefined && !!wake)
  );
};
const auditStepState = (call: ToolTraceEvent): StepState => {
  if (isToolHandoff(call)) return 'handedOff';
  if (call.is_error === true) return 'failed';
  return call.type === 'tool_call_started' ? 'waiting' : 'done';
};
const summarizeAudit = (run: FoldedSilentRun, viewerId?: string) => {
  const calls: ((ToolTraceEvent & { name: string }) | undefined)[] = [];
  // Version 2 audits already carry one row per execution, even across restarts.
  const foldLegacyCalls = !isToolTraceV2(run.content);
  const outstanding = new Map<string, number[]>();
  for (const frame of getContentToolTraceEvents(run.content) ?? []) {
    const name = frame.tool_name;
    if (typeof name !== 'string' || !name) continue;
    const id = foldLegacyCalls ? toolTraceCallId(frame) : undefined;
    const key = id && JSON.stringify([id, name]);
    let started: ToolTraceEvent | undefined;
    if (key) {
      const starts = outstanding.get(key) ?? [];
      if (frame.type === 'tool_call_started') {
        starts.push(calls.length);
        outstanding.set(key, starts);
      } else if (frame.type === 'tool_call_completed' || frame.type === undefined) {
        const index = starts.shift();
        if (index !== undefined) {
          started = calls[index];
          calls[index] = undefined;
        }
        if (!starts.length) outstanding.delete(key);
      }
    }
    calls.push({
      ...started,
      ...frame,
      type: frame.type,
      background_job_id: frame.background_job_id,
      name,
    });
  }
  const senderLabel =
    isTrustedMindroomAgent(run.sender, viewerId) &&
    getMxIdLocalPart(run.sender) === `${AGENT_USERNAME_PREFIX}${run.agent}`
      ? `@${run.agent}`
      : run.sender;
  return {
    run,
    title: run.description ?? (isTriggerCheck(run) && !run.wake ? undefined : run.taskId),
    senderLabel,
    errors: calls.filter((call) => call && auditStepState(call) === 'failed').length,
    calls: calls.flatMap((call, index) => (call ? [[index, call] as const] : [])),
  };
};
type Audit = ReturnType<typeof summarizeAudit>;
const started = (run: FoldedSilentRun, locale: string) =>
  new Date(run.startedAt ?? run.endedAt).toLocaleString(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
const duration = (run: FoldedSilentRun, locale: string) =>
  run.startedAt === undefined ? undefined : formatWorkDuration(run.endedAt - run.startedAt, locale);
const MIDDOT = ' · ';
const Dot = () => <span aria-hidden>·</span>;

function QuietReplyWork({ run, children }: { run: FoldedSilentRun; children: ReactNode }) {
  const mx = useOptionalMatrixClient();
  const roomId = useRoomOptionally()?.roomId;
  const parserOptions = useMemo(
    () =>
      mx
        ? getReactCustomHtmlParser(mx, roomId, {
            linkifyOpts: LINKIFY_OPTS,
            matrixReferences: true,
          })
        : {},
    [mx, roomId]
  );
  return (
    <ToolCallMessageContext value={{ roomId, eventId: run.id }}>
      <Suspense fallback={null}>
        <ReplyReasoning
          content={run.content}
          html={undefined}
          htmlReactParserOptions={parserOptions}
        >
          {null}
        </ReplyReasoning>
      </Suspense>
      {children}
    </ToolCallMessageContext>
  );
}

function SilentRunAuditCard({
  run,
  calls,
  title,
  senderLabel,
  embedded,
  showSender = true,
  children,
}: Audit & {
  embedded?: boolean;
  showSender?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const info = getAiRunInfo(run.content);
  const tokens = info && getAiRunTokenParts(info)?.total;
  const taskId = run.taskId ?? run.wake?.content['io.mindroom.scheduled_task_id'];
  const metadata = [
    !embedded && started(run, locale),
    !embedded && duration(run, locale),
    info && getAiRunCompactModelLabel(info),
    tokens && t('mindroomUi.messages.compactionSeam.value.tokens', { n: tokens }),
    info?.costUsd !== undefined && formatCostUsd(info.costUsd, locale),
  ].filter(Boolean);
  const tools = calls.length > 0 && (
    <div className={css.AuditTools}>
      {calls.map(([id, call]) => {
        const args = typeof call.args_preview === 'string' ? call.args_preview : undefined;
        return (
          <LiveStepRow
            key={id}
            state={auditStepState(call)}
            toolName={call.name}
            arg={extractPrimaryArg(args)}
            detailText={extractStepDetail(call.name, args)}
            startedAt={toolStartedAt(call)}
            endedAt={toolEndedAt(call)}
            output={normalizeToolOutput(call.progress)}
            result={normalizeToolOutput(call.result_preview)}
          />
        );
      })}
    </div>
  );
  return (
    <div
      className={embedded ? `${css.AuditCard} ${css.AuditInset}` : css.AuditCard}
      data-silent-run-card=""
    >
      <div className={css.AuditLine}>
        {!embedded && (title || run.taskId) && (
          <strong>
            <bdi>{title ?? t('roomTriggers.kind.unknown')}</bdi>
          </strong>
        )}
        {showSender && <bdi className={css.AuditMuted}>{senderLabel}</bdi>}
        <span className={css.AuditOutcome}>
          {t(
            run.outcome === 'no_report'
              ? 'mindroomUi.messages.silentRun.noReport'
              : 'mindroomUi.messages.silentRun.suppressed'
          )}
        </span>
      </div>
      {(metadata.length > 0 || typeof taskId === 'string') && (
        <div className={css.AuditMeta}>
          {metadata.length > 0 && <bdi>{metadata.join(MIDDOT)}</bdi>}
          {typeof taskId === 'string' && (
            <>
              {metadata.length > 0 && <Dot />}
              <span className={css.AuditId}>
                <bdi>
                  <code>{taskId}</code>
                </bdi>
                <StepCopyButton text={taskId} copyLabel={t('roomSchedules.copyId')} />
              </span>
            </>
          )}
        </div>
      )}
      {run.prompt && (!run.wake || run.wake.notice) && (
        <div dir="auto" className={css.AuditPrompt}>
          {run.prompt}
        </div>
      )}
      {run.taskId === undefined ? <QuietReplyWork run={run}>{tools}</QuietReplyWork> : tools}
      {run.truncated && (
        <div className={css.AuditMuted}>{t('mindroomUi.messages.silentRun.truncated')}</div>
      )}
      {children}
    </div>
  );
}

function WakeBody({ wake }: { wake: FoldedWake }) {
  const mx = useMatrixClient();
  const roomId = wake.event.getRoomId();
  const inlineMedia = useInlineMedia(wake.content, wake.event);
  const parserOptions = useMemo(
    () =>
      getReactCustomHtmlParser(mx, roomId, {
        linkifyOpts: LINKIFY_OPTS,
        matrixReferences: true,
      }),
    [mx, roomId]
  );
  const { body } = wake.content;
  if (typeof body !== 'string') return null;
  const customBody = getFormattedMessageBody(wake.content);
  return (
    <div
      dir="auto"
      className={css.AuditPrompt}
      style={customBody ? { whiteSpace: 'normal' } : undefined}
    >
      <RenderBody
        body={trimReplyFromBody(body)}
        customBody={customBody}
        htmlReactParserOptions={parserOptions}
        linkifyOpts={LINKIFY_OPTS}
        inlineMedia={inlineMedia}
      />
    </div>
  );
}

function AuditRunRow({
  audit,
  sharedTitle,
  sharedSender,
  renderReplyDetails,
}: {
  audit: Audit;
  sharedTitle?: string;
  sharedSender?: string;
  renderReplyDetails?: (run: FoldedSilentRun) => ReactNode;
}) {
  const { run, title, calls, errors } = audit;
  const { t } = useTranslation();
  const [hour24Clock] = useHour24Clock();
  const dateFormatString = useSettingValue(settingsAtom, 'dateFormatString');
  const wake = run.wake;
  const notice = wake?.notice;
  const trigger = notice?.kind === 'trigger-wake' ? notice.wake : undefined;
  const nameKey = triggerWakeNameKey(trigger);
  const name = nameKey
    ? t(nameKey)
    : notice?.kind === 'todo-poke'
      ? t('mindroomUi.messages.todoPokeMarker.readyCount', { count: notice.poke.totalCount })
      : revealDirectionControls(
          run.description ??
            trigger?.kind ??
            title ??
            t(run.taskId ? 'roomTriggers.kind.unknown' : `${KEY}.noReport`)
        );
  const locale = useAppLanguageCode();
  const [open, setOpen] = usePersistedDisclosure(`${DISCLOSURE_KEY_PREFIX}silent-card:${run.id}`);
  return (
    <div className={css.AuditItem}>
      {/* eslint-disable-next-line mindroom/no-raw-button -- The wrapped audit disclosure needs an inset focus ring inside clipped row chrome. */}
      <button
        type="button"
        className={css.AuditRowButton}
        data-message-disclosure-toggle=""
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className={css.AuditMeta}>
          {(wake || !sharedTitle) && (
            <>
              <bdi>{name}</bdi>
              <Dot />
            </>
          )}
          <Time
            ts={run.endedAt}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
            showToday
          />
        </span>
        <span className={css.AuditRowStats}>
          <bdi>{duration(run, locale)}</bdi>
          {errors > 0 ? (
            <span className={css.AuditRowError}>
              {t('mindroomUi.messages.silentRun.errors', { count: errors })}
            </span>
          ) : calls.length > 0 ? (
            t('mindroomUi.backgroundJobs.tools', { count: calls.length })
          ) : null}
          <span className={css.Chevron} aria-hidden>
            {open ? '▾' : '▸'}
          </span>
        </span>
      </button>
      {open && (
        <>
          {wake &&
            (notice?.kind === 'trigger-wake' ? (
              <TriggerWakeDetails
                wake={notice.wake}
                roomId={wake.event.getRoomId()}
                event={wake.event}
              />
            ) : notice?.kind === 'todo-poke' ? (
              <TodoPokeMarker
                poke={notice.poke}
                ts={wake.event.getTs()}
                senderId={wake.event.getSender()}
              />
            ) : (
              <WakeBody wake={wake} />
            ))}
          <SilentRunAuditCard {...audit} embedded showSender={!sharedSender}>
            {renderReplyDetails?.(run)}
          </SilentRunAuditCard>
        </>
      )}
    </div>
  );
}

export function SilentRunBreak({
  runs,
  viewerId,
  renderReplyDetails,
}: {
  runs: readonly FoldedSilentRun[];
  viewerId?: string;
  renderReplyDetails?: (run: FoldedSilentRun) => ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const [hour24Clock] = useHour24Clock();
  const dateFormat = useSettingValue(settingsAtom, 'dateFormatString');
  const keys = useMemo(
    () => runs.map((run) => `${DISCLOSURE_KEY_PREFIX}silent-fold:${run.id}`),
    [runs]
  );
  const [open, setOpen] = usePersistedDisclosure(keys);
  const [all, setAll] = useState(false);
  const audits = useMemo(() => runs.map((run) => summarizeAudit(run, viewerId)), [runs, viewerId]);
  const count = audits.length;
  const first = audits[0];
  const only = count === 1 && !first?.run.wake ? first : undefined;
  const name = first?.run.description;
  const sharedTitle =
    name && audits.every(({ run }) => run.description === name) ? name : undefined;
  const labelsBySender = new Map<string, string>();
  for (const { run, senderLabel } of audits) {
    if (!labelsBySender.has(run.sender) || senderLabel !== run.sender)
      labelsBySender.set(run.sender, senderLabel);
  }
  const senders = [...labelsBySender.values()];
  const sharedSender = sharedTitle && senders.length === 1 ? senders[0] : undefined;
  const latest = audits.reduce((ts, { run }) => Math.max(ts, run.endedAt), 0);
  const errors = audits.reduce((total, audit) => total + audit.errors, 0);
  const updates = runs.every(isTriggerCheck);
  const summary = [
    t(updates ? `${KEY}.updates` : count === 1 ? `${KEY}.checksOnce` : `${KEY}.checks`, { count }),
    audits.every(({ run }) => run.outcome === 'no_report') && t(`${KEY}.nothingToReport`),
  ]
    .filter(Boolean)
    .join(MIDDOT);
  const agents = senders.length > 1 ? senders.join(', ') : undefined;
  const stamp = today(latest)
    ? timeHourMinute(latest, hour24Clock, i18n.language)
    : yesterday(latest)
      ? t('mindroomUi.threads.mindroomRoomTimeline.yesterday')
      : localDigits(dayjs(latest).format(dateFormat), i18n.language);
  const errorLabel = errors > 0 ? t(`${KEY}.errors`, { count: errors }) : undefined;
  const label = (
    <>
      {summary}
      {sharedTitle && (
        <>
          {MIDDOT}
          <bdi>{sharedTitle}</bdi>
        </>
      )}
      {agents && (
        <>
          {MIDDOT}
          <bdi>{agents}</bdi>
        </>
      )}
    </>
  );
  return (
    <>
      <TimelineDisclosure
        kind="silent"
        label={label}
        open={open}
        onToggle={() => setOpen(!open)}
        suffix={
          <span className={css.AuditSuffix}>
            {MIDDOT}
            <time dateTime={new Date(latest).toISOString()} dir="auto">
              {stamp}
            </time>
            {errorLabel && (
              <span className={css.AuditMuted}>
                {MIDDOT}
                {errorLabel}
              </span>
            )}
          </span>
        }
      />
      {open && (
        <div className={css.AuditPanel}>
          {only ? (
            <SilentRunAuditCard {...only}>{renderReplyDetails?.(only.run)}</SilentRunAuditCard>
          ) : (
            <>
              {sharedTitle && (
                <div className={css.AuditGroupHeader}>
                  <bdi>{sharedTitle}</bdi>
                  {sharedSender && (
                    <>
                      {MIDDOT}
                      <bdi>{sharedSender}</bdi>
                    </>
                  )}
                </div>
              )}
              {[...audits]
                .sort((a, b) => a.run.endedAt - b.run.endedAt)
                .slice(all ? 0 : -DEFAULT_RUNS)
                .reverse()
                .map((audit) => (
                  <AuditRunRow
                    key={audit.run.id}
                    audit={audit}
                    sharedTitle={sharedTitle}
                    sharedSender={sharedSender}
                    renderReplyDetails={renderReplyDetails}
                  />
                ))}
              {!all && count > DEFAULT_RUNS && (
                // eslint-disable-next-line mindroom/no-raw-button -- The clipped audit footer owns the full Show All target and its inset focus ring.
                <button type="button" className={css.AuditFooter} onClick={() => setAll(true)}>
                  {t('mindroomUi.messages.silentRun.showAll', { count })}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}
