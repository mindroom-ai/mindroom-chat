import type { MatrixEvent } from 'matrix-js-sdk';
import type { TFunction } from 'i18next';
import { formatWorkDuration } from '../../lib/time';
import {
  isLiveWorkflowRunStatus,
  type WorkflowNodeStatus,
  type WorkflowRunCounts,
  type WorkflowRunStatus,
  type WorkflowRunUsage,
  type WorkflowWaitingOn,
} from '../../matrix/protocol/workflowFrame';
import { formatCostUsd, formatLowerBoundCostUsd } from '../agent-run/aiRunDisplay';
import type { WorkflowRunView } from '../live/workflowRunStore';

export const workflowRunCardUpdatedAt = (
  event?: MatrixEvent,
  edit?: MatrixEvent
): number | undefined => {
  const ts = edit?.getTs() ?? event?.getTs();
  return ts && ts > 0 ? ts : undefined;
};

const STATUS_KEYS = {
  starting: 'mindroomUi.workflowRun.status.starting',
  running: 'mindroomUi.workflowRun.status.running',
  waiting: 'mindroomUi.workflowRun.status.waiting',
  completed: 'mindroomUi.workflowRun.status.completed',
  failed: 'mindroomUi.workflowRun.status.failed',
  cancelled: 'mindroomUi.workflowRun.status.cancelled',
  interrupted: 'mindroomUi.workflowRun.status.interrupted',
} as const satisfies Record<WorkflowRunStatus, string>;

export const workflowRunStatusLabel = (status: WorkflowRunStatus, t: TFunction): string =>
  t(STATUS_KEYS[status]);

const WAITING_ON_KEYS = {
  user: 'mindroomUi.workflowRun.node.waitingOn.user',
  approval: 'mindroomUi.workflowRun.node.waitingOn.approval',
  peer: 'mindroomUi.workflowRun.node.waitingOn.peer',
  secret: 'mindroomUi.backgroundJobs.waitingSecret',
  desktop: 'mindroomUi.backgroundJobs.waitingDesktop',
} as const satisfies Record<WorkflowWaitingOn, string>;

export const WORKER_WAIT_KEYS = {
  sandbox: 'mindroomUi.workflowRun.node.sandboxStartup',
  worker: 'mindroomUi.workflowRun.node.workerWait',
} as const;

export const workflowNodeStatusLabel = (
  status: WorkflowNodeStatus,
  t: TFunction,
  waitingOn: WorkflowWaitingOn | null
): string =>
  status === 'waiting' && waitingOn
    ? t(WAITING_ON_KEYS[waitingOn])
    : status === 'queued'
      ? t('mindroomUi.workflowRun.node.queued')
      : status === 'indeterminate'
        ? t('mindroomUi.workflowRun.node.mayHaveRun')
        : workflowRunStatusLabel(status, t);

export const workflowRunHeading = (
  meta: { title: string | null; name?: string | null },
  t: TFunction
): string => meta.title || meta.name || t('mindroomUi.workflowRun.title');

export const workflowRunLiveStatus = (
  view: Pick<WorkflowRunView, 'status' | 'statusText' | 'graph'>
): string | undefined => {
  if (!isLiveWorkflowRunStatus(view.status)) return undefined;
  if (view.statusText) return view.statusText;

  const log = view.graph?.log;
  if (log) {
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const line = log[i]?.trim();
      if (line) return line;
    }
  }
  return undefined;
};

export const workflowRunCountsLine = (
  { counts, status }: { counts: WorkflowRunCounts; status: WorkflowRunStatus },
  t: TFunction
): string =>
  isLiveWorkflowRunStatus(status)
    ? t('mindroomUi.workflowRun.counts', {
        count: counts.completed,
        running: counts.running,
        waiting: counts.waiting,
      })
    : t('mindroomUi.workflowRun.stepsDone', { count: counts.completed });

const workflowRunCostLine = (
  usage: WorkflowRunUsage,
  t: TFunction,
  language: string
): string | undefined => {
  if (usage.costUsd === undefined) return undefined;
  if (usage.costUnknown) {
    return t('mindroomUi.workflowRun.costAtLeast', {
      spent: formatLowerBoundCostUsd(usage.costUsd, language),
    });
  }
  const spent = formatCostUsd(usage.costUsd, language);
  if (usage.projectedCostUsd !== undefined && usage.projectedCostUsd > usage.costUsd + 1e-6) {
    return t('mindroomUi.workflowRun.cost', {
      spent,
      projected: formatCostUsd(usage.projectedCostUsd, language),
    });
  }
  return usage.costUsd > 0 || usage.inputTokens + usage.outputTokens > 0 ? spent : undefined;
};

export const workflowElapsedMs = (
  startedAt: number | null,
  endedAt: number | null,
  liveNow: number | null = null
): number | undefined => {
  if (startedAt === null) return undefined;
  if (liveNow !== null && liveNow > 0) return Math.max(0, liveNow - startedAt * 1000);
  return endedAt === null ? undefined : Math.max(0, (endedAt - startedAt) * 1000);
};

export const formatWorkflowElapsed = (
  startedAt: number | null,
  endedAt: number | null,
  liveNow: number | null,
  language: string
): string | undefined => {
  const elapsed = workflowElapsedMs(startedAt, endedAt, liveNow);
  return elapsed === undefined ? undefined : formatWorkDuration(elapsed, language);
};

export const workflowRunFailedSteps = (counts: WorkflowRunCounts): number =>
  counts.failed + counts.indeterminate;

export const workflowRunMetricParts = (
  view: Pick<WorkflowRunView, 'counts' | 'usage' | 'startedAt' | 'endedAt' | 'status'>,
  t: TFunction,
  language: string,
  liveNow: number | null
) => {
  const failed = workflowRunFailedSteps(view.counts);
  return {
    counts: workflowRunCountsLine(view, t),
    failed: failed > 0 ? t('mindroomUi.workflowRun.failedCount', { count: failed }) : undefined,
    cost: workflowRunCostLine(view.usage, t, language),
    elapsed: formatWorkflowElapsed(view.startedAt, view.endedAt, liveNow, language),
  };
};

export const workflowRunReceiptLine = (view: WorkflowRunView, t: TFunction, language: string) => {
  const error = view.error?.trim();
  if ((view.status === 'failed' || view.status === 'interrupted') && error) {
    return { text: error, error: view.status };
  }
  return {
    text: Object.values(workflowRunMetricParts(view, t, language, null))
      .filter(Boolean)
      .join(' · '),
  };
};

export type FinishedWorkflowStatus = keyof typeof WORKFLOW_FINISHED_GLYPH;
export const WORKFLOW_FINISHED_GLYPH = {
  completed: '✓',
  failed: '✕',
  interrupted: '!',
  cancelled: '–',
} as const;

export const isFinishedWorkflowStatus = (
  status: WorkflowRunStatus
): status is FinishedWorkflowStatus => !isLiveWorkflowRunStatus(status);

export type WorkflowRunShelfSummary = {
  status: FinishedWorkflowStatus;
  completedSteps: number;
  costUsd: number | undefined;
  costUnknown: boolean;
  counts: Record<FinishedWorkflowStatus, number>;
};

export const workflowRunShelfLine = (
  summary: WorkflowRunShelfSummary,
  t: TFunction,
  language: string
) => {
  const { counts, completedSteps, costUsd, costUnknown } = summary;
  const cost =
    costUsd === undefined
      ? t('mindroomUi.workflowRun.shelf.costUnknown')
      : costUnknown
        ? t('mindroomUi.workflowRun.shelf.costAtLeast', {
            spent: formatLowerBoundCostUsd(costUsd, language),
          })
        : formatCostUsd(costUsd, language);
  return [
    t('mindroomUi.workflowRun.shelf.doneCount', { count: counts.completed }),
    counts.failed ? t('mindroomUi.workflowRun.failedCount', { count: counts.failed }) : undefined,
    counts.interrupted
      ? t('mindroomUi.workflowRun.shelf.interruptedCount', { count: counts.interrupted })
      : undefined,
    counts.cancelled
      ? t('mindroomUi.workflowRun.shelf.cancelledCount', { count: counts.cancelled })
      : undefined,
    t('mindroomUi.workflowRun.stepsDone', { count: completedSteps }),
    cost,
  ]
    .filter(Boolean)
    .join(' · ');
};
