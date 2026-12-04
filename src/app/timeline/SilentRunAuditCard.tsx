import { useMemo, useState } from 'react';
import { Button } from 'folds';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { formatWorkDuration } from '../lib/time';
import { getAiRunInfo } from '../matrix/protocol/aiRun';
import { getAiRunCompactModelLabel } from '../matrix/protocol/aiRunModelLabel';
import type { SilentRun } from '../matrix/protocol/silentScheduleRun';
import {
  getContentToolTraceEvents,
  toolEndedAt,
  toolStartedAt,
  toolTraceCallId,
} from '../matrix/protocol/toolTrace';
import { formatCostUsd, getAiRunTokenParts } from '../messages/agent-run/aiRunDisplay';
import {
  extractPrimaryArg,
  extractStepDetail,
  LiveStepRow,
  normalizeToolOutput,
  StepCopyButton,
} from '../messages/agent-run/LiveStepRow';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../ui/manualExpansionState';
import { DashedTimelineDisclosure } from './MembershipBreak';
import * as css from './TurnBreak.css';

const DEFAULT_RUNS = 10;
const AUDIT_ACTION = { size: '300', fill: 'None', variant: 'Secondary' } as const;
const summarizeAudit = (run: SilentRun) => ({
  run,
  calls: [
    ...new Map(
      getContentToolTraceEvents(run.content)?.flatMap((event, index) =>
        typeof event.tool_name === 'string' && event.tool_name
          ? [[toolTraceCallId(event) ?? index, { ...event, name: event.tool_name }] as const]
          : []
      )
    ),
  ],
});
type Audit = ReturnType<typeof summarizeAudit>;
const started = (run: SilentRun, locale: string) =>
  new Date(run.startedAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });

function SilentRunAuditCard({ run, calls }: Audit) {
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const info = getAiRunInfo(run.content);
  const tokens = info && getAiRunTokenParts(info)?.total;
  const usage = [
    info && getAiRunCompactModelLabel(info),
    tokens && t('mindroomUi.messages.compactionSeam.value.tokens', { n: tokens }),
    info?.costUsd !== undefined && formatCostUsd(info.costUsd, locale),
  ].filter(Boolean);
  return (
    <div className={css.AuditCard} data-silent-run-card="">
      <div>
        <strong>
          <bdi>{run.description ?? run.taskId}</bdi>
        </strong>
        {' · '}
        <bdi>@{run.agent}</bdi>{' '}
        <span className={css.AuditOutcome}>
          {t(
            run.outcome === 'no_report'
              ? 'mindroomUi.messages.silentRun.noReport'
              : 'mindroomUi.messages.silentRun.suppressed'
          )}
        </span>
      </div>
      <div className={css.AuditMuted}>
        <bdi>{started(run, locale)}</bdi>
        {' · '}
        {formatWorkDuration(run.endedAt - run.startedAt, locale)}
      </div>
      {usage.length > 0 && (
        <div className={css.AuditMuted}>
          <bdi>{usage.join(' · ')}</bdi>
        </div>
      )}
      <div>
        {t('roomSchedules.taskId')}
        {': '}
        <bdi>
          <code>{run.taskId}</code>
        </bdi>{' '}
        <StepCopyButton text={run.taskId} copyLabel={t('roomSchedules.copyId')} />
      </div>
      {run.prompt && (
        <div dir="auto" className={css.AuditPrompt}>
          {run.prompt}
        </div>
      )}
      {run.truncated && (
        <div className={css.AuditMuted}>{t('mindroomUi.messages.silentRun.truncated')}</div>
      )}
      {calls.map(([id, call]) => {
        const args = typeof call.args_preview === 'string' ? call.args_preview : undefined;
        return (
          <LiveStepRow
            key={id}
            state={
              call.is_error === true
                ? 'failed'
                : call.type === 'tool_call_started'
                  ? 'waiting'
                  : 'done'
            }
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
}

function AuditRunRow({ audit }: { audit: Audit }) {
  const { run } = audit;
  const locale = useAppLanguageCode();
  const [open, setOpen] = usePersistedDisclosure(`${DISCLOSURE_KEY_PREFIX}silent-card:${run.id}`);
  return (
    <div>
      <Button {...AUDIT_ACTION} aria-expanded={open} onClick={() => setOpen(!open)}>
        <bdi>{run.description ?? run.taskId}</bdi>
        {' · '}
        <bdi>{started(run, locale)}</bdi>
      </Button>
      {open && <SilentRunAuditCard {...audit} />}
    </div>
  );
}

export function SilentRunBreak({ runs }: { runs: readonly SilentRun[] }) {
  const { t } = useTranslation();
  const keys = useMemo(
    () => runs.map((run) => `${DISCLOSURE_KEY_PREFIX}silent-fold:${run.id}`),
    [runs]
  );
  const [open, setOpen] = usePersistedDisclosure(keys);
  const [all, setAll] = useState(false);
  const audits = useMemo(() => runs.map(summarizeAudit), [runs]);
  const count = audits.length;
  const only = count === 1 ? audits[0] : undefined;
  const errors = audits.reduce(
    (total, { calls }) => total + calls.filter(([, call]) => call.is_error === true).length,
    0
  );
  const label = (
    <>
      {t('mindroomUi.messages.silentRun.checks', { count })}
      {only && (
        <>
          {' · '}
          <bdi>{only.run.description ?? `@${only.run.agent}`}</bdi>
        </>
      )}
    </>
  );
  return (
    <>
      <DashedTimelineDisclosure
        silent
        label={label}
        open={open}
        onToggle={() => setOpen(!open)}
        suffix={
          errors > 0 && (
            <span className={css.AuditError}>
              {'· '}
              {t('mindroomUi.messages.silentRun.errors', { count: errors })}
            </span>
          )
        }
      />
      {open && (
        <div className={css.AuditPanel}>
          {only ? (
            <SilentRunAuditCard {...only} />
          ) : (
            <>
              {audits
                .slice(all ? 0 : -DEFAULT_RUNS)
                .reverse()
                .map((audit) => (
                  <AuditRunRow key={audit.run.id} audit={audit} />
                ))}
              {!all && count > DEFAULT_RUNS && (
                <Button {...AUDIT_ACTION} onClick={() => setAll(true)}>
                  {t('mindroomUi.messages.silentRun.showAll', { count })}
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}
