import type { TFunction } from 'i18next';
import type { Room } from 'matrix-js-sdk';
import { agentMember } from '../approvals/approvalPeople';
import { getMemberDisplayName } from '../matrix/room';
import {
  isPassiveService,
  type BackgroundJob,
  type BackgroundJobWaitingOn,
} from '../matrix/protocol/backgroundJobsContract';
import {
  isActiveSubagentStatus,
  isFailedRun,
  isRestartInterrupted,
} from '../matrix/protocol/subagentFrame';
import type { SubagentRun } from '../messages/live/subagentRunStore';
import type { WorkflowRunEntry } from '../messages/live/workflowRunStore';
import { workflowRunHeading } from '../messages/workflow-run/workflowRunLabels';
import { runToolCall, type ToolActivity } from '../subagents/runActivity';
import { runOfJob } from '../subagents/runJob';
import { plainToolName } from '../ui/toolNames';
import type { SubagentJobHint } from './subagentJobHints';

export type BackgroundJobsBarItem = {
  jobId: string;
  // The job's own name, for its row, its Stop button and errors.
  name: string;
  plainName?: string;
  waitingOn?: BackgroundJobWaitingOn;
  service?: boolean;
  // Its cancel was sent from this client, or requested anywhere else.
  stopping: boolean;
  // It ended, and the bar keeps it while the agent's reply goes on; nothing is left to stop.
  finished: boolean;
  // A held sub-agent job's outcome, distinct from its removal from the live jobs list.
  heldSubagentOutcome?: HeldSubagentOutcome;
  // A sub-agent's run, which the room's Sub-agents panel shows: its row's name opens the panel.
  subagent: boolean;
  headline: string;
  hint?: SubagentJobHint;
  // Workflow run job (`kind: 'workflow'`), holding its run ID (or empty string before arrival).
  workflow?: string;
  // Live state of a workflow run job, joined by `job.workflow`.
  workflowRun?: WorkflowRunEntry;
  // The thread it runs for (its root's ID), or null for the room's own timeline.
  threadId: string | null;
  // How it stands, as its row's dot shows it.
  state: JobState;
  // A sub-agent job's agent: its run's, else the job's tool, which names the agent it delegates to.
  agent?: string;
  // The duration starts at job creation or an exact resumed turn, in ms.
  startedAt: number;
  elapsedKind?: 'jobAge' | 'turnElapsed';
  // A sub-agent's newest turn, joined by the sub-agent the job names; none before its first frame.
  run?: SubagentRun;
  // What it does now: a tool job's own call in its reply, a sub-agent's run's current call.
  activity?: JobActivity;
  // How many listed sub-agent jobs it runs under, at most `MAX_JOB_DEPTH`.
  depth: number;
};

export type JobActivity = ToolActivity;

export type JobKind = 'workflow' | 'subagent' | 'tool';

export type JobState = 'running' | 'waiting' | 'stopping' | 'finished';

type HeldSubagentOutcome =
  'ended' | 'completed' | 'failed' | 'denied' | 'interrupted' | 'cancelled';

const heldSubagentOutcomeOf = (
  runId: string | undefined,
  run: SubagentRun | undefined
): HeldSubagentOutcome => {
  // The newest turn in the session can describe the job, but cannot settle it.
  if (!run || run.run !== runId) return 'ended';
  const { meta } = run;
  if (isActiveSubagentStatus(meta.status)) return 'ended';
  return isRestartInterrupted(meta) ? 'interrupted' : meta.status;
};

export const heldJobLabel = (t: TFunction, outcome: HeldSubagentOutcome = 'completed'): string =>
  outcome === 'ended' ? t('mindroomUi.backgroundJobs.ended') : t(`mindroomUi.subagents.${outcome}`);

export const isCompletedJob = ({
  finished,
  heldSubagentOutcome = 'completed',
}: BackgroundJobsBarItem): boolean => finished && heldSubagentOutcome === 'completed';

export const isFailedJob = ({ heldSubagentOutcome, run }: BackgroundJobsBarItem): boolean =>
  heldSubagentOutcome !== undefined &&
  heldSubagentOutcome !== 'ended' &&
  !!run &&
  isFailedRun(run.meta);

export type BackgroundJobsBarModel = {
  // How the jobs stand, the bar's name: one job's state and name, or how many run.
  title: string;
  // The listed bar's title line: how many jobs run, or ran.
  heading: string;
  // Narrow bars keep both inventory counts without the long job label or the truncation note.
  serviceInventory?: { compactHeading: string };
  stopAllFailure: string;
  // Sub-agents first, each child right under its parent, then tools; oldest first in each.
  items: BackgroundJobsBarItem[];
  // The items by kind, one group per kind present.
  groups: { kind: JobKind; items: BackgroundJobsBarItem[] }[];
  summary: {
    subagents: number;
    tools: number;
    waiting: number;
    waitingKind?: 'approval' | 'waiting';
  };
};

/** What the bar joins the jobs to: the room's sub-agent runs, and each tool job's call. */
export type BackgroundJobLookups = {
  runs: readonly SubagentRun[];
  // The call in the job's own agent's reply in the job's conversation.
  toolCallFor: (job: BackgroundJob) => JobActivity | undefined;
  // Workflow runs in the room keyed by run ID (`wf-...`).
  workflowRuns?: ReadonlyMap<string, WorkflowRunEntry>;
  subagentHintFor?: (job: BackgroundJob) => SubagentJobHint | undefined;
};

/** The same name is shown on the row and announced by its Stop button. */
const subagentHeadline = (
  job: BackgroundJob,
  run: SubagentRun | undefined,
  hint: SubagentJobHint | undefined,
  room?: Room
): string => {
  const described = run?.meta.title || run?.meta.task?.split('\n', 1)[0];
  if (described) return described;
  const agent = run?.meta.agent ?? job.tool;
  const member = room && agentMember(room, agent);
  const name = (room && member && getMemberDisplayName(room, member.userId)) || agent;
  if (run) return name;
  const identity = `${name} #${(job.subagent ?? job.jobId).slice(0, 8)}`;
  return hint?.title ? `${hint.title} · ${identity}` : identity;
};

const NO_LOOKUPS: BackgroundJobLookups = {
  runs: [],
  toolCallFor: () => undefined,
  workflowRuns: new Map(),
};

export const MAX_JOB_DEPTH = 3;

const jobName = (job: BackgroundJob, t: TFunction, workflowRun?: WorkflowRunEntry): string => {
  if (job.kind === 'workflow') {
    return workflowRun
      ? workflowRunHeading(workflowRun.meta, t)
      : t('mindroomUi.workflowRun.title');
  }
  return job.kind === 'subagent'
    ? t('mindroomUi.backgroundJobs.subagent', { tool: job.tool })
    : job.tool;
};

const waitingTitles = {
  approval: 'mindroomUi.backgroundJobs.awaitingApproval',
  secret: 'mindroomUi.backgroundJobs.awaitingSecret',
  desktop: 'mindroomUi.backgroundJobs.awaitingDesktop',
  user: 'mindroomUi.backgroundJobs.awaitingAnswer',
} as const;

const WORKFLOW_WAIT_PRIORITY = ['approval', 'secret', 'desktop', 'user'] as const;

const workflowWaitKind = (workflowRun?: WorkflowRunEntry): BackgroundJobWaitingOn | undefined => {
  const waitingNodes = workflowRun?.graph.nodes.filter((node) => node.status === 'waiting') ?? [];
  const reason = WORKFLOW_WAIT_PRIORITY.find((kind) =>
    waitingNodes.some((node) => node.waitingOn === kind)
  );
  if (reason) return reason;
  if (workflowRun?.meta.status !== 'waiting') return undefined;
  return waitingNodes.length > 0 && waitingNodes.every((n) => n.waitingOn === 'peer')
    ? undefined
    : 'user';
};

/** The status the bar gives the jobs it keeps after they ended; agents list only live jobs. */
export const FINISHED_JOB_STATUS = 'finished';

const joinJob = (
  job: BackgroundJob,
  { runs, toolCallFor, workflowRuns }: BackgroundJobLookups,
  details: boolean
): Pick<BackgroundJobsBarItem, 'run' | 'workflowRun' | 'activity' | 'agent'> => {
  if (job.kind === 'workflow') {
    const workflowRun = job.workflow ? workflowRuns?.get(job.workflow) : undefined;
    return {
      ...(workflowRun ? { workflowRun, agent: workflowRun.meta.agent } : {}),
    };
  }
  if (job.kind === 'subagent') {
    const run = runOfJob(runs, job);
    // Don't show activity once the job ends, even if the run's last frame hasn't arrived yet.
    const activity =
      details && run && job.status !== FINISHED_JOB_STATUS ? runToolCall(run) : undefined;
    return {
      agent: run?.meta.agent ?? job.tool,
      ...(run ? { run } : {}),
      ...(activity ? { activity } : {}),
    };
  }
  const activity = toolCallFor(job);
  return activity ? { activity } : {};
};

/** Each sub-agent job right after the listed job whose run started it, one step deeper. */
const nest = (items: BackgroundJobsBarItem[], runs: Map<string, string | undefined>) => {
  const byRun = new Map<string, BackgroundJobsBarItem>();
  items.forEach((item) => {
    const run = item.run?.run ?? runs.get(item.jobId);
    if (run) byRun.set(run, item);
  });
  const parentOf = (item: BackgroundJobsBarItem) => {
    const parent = item.run?.meta.parent;
    return parent ? byRun.get(parent) : undefined;
  };
  // A job is on top when no listed job started it, or when its parents lead back to itself.
  const onTop = (item: BackgroundJobsBarItem) => {
    const seen = new Set([item]);
    for (let above = parentOf(item); above; above = parentOf(above)) {
      if (seen.has(above)) return true;
      seen.add(above);
    }
    return !parentOf(item);
  };
  const placed: BackgroundJobsBarItem[] = [];
  const place = (item: BackgroundJobsBarItem, depth: number) => {
    placed.push({ ...item, depth: Math.min(depth, MAX_JOB_DEPTH) });
    items
      .filter((child) => parentOf(child) === item && !onTop(child))
      .forEach((child) => place(child, depth + 1));
  };
  items.filter(onTop).forEach((item) => place(item, 0));
  return placed;
};

/** The jobs bar for a view's background jobs, or nothing when it has none. */
export const presentBackgroundJobs = (
  jobs: BackgroundJob[],
  // Whether this client sent a cancel for the job.
  cancelSent: (jobId: string) => boolean,
  t: TFunction,
  // The view's live jobs, listed or not; more than listed when the agents list only their newest.
  total = jobs.length,
  lookups = NO_LOOKUPS,
  // Whether the reader shows the usage details (`showUsageDetails`), which name a tool job by its tool.
  details = true,
  // Only the whole-room view knows the count of passive services not listed.
  passiveTotal?: number,
  room?: Room
): BackgroundJobsBarModel | null => {
  const [first] = jobs;
  if (!first) return null;
  const several = jobs.length > 1;
  const listed = jobs.map((job): BackgroundJobsBarItem => {
    const joined = joinJob(job, lookups, details);
    const isWorkflow = job.kind === 'workflow';
    const finished = job.status === FINISHED_JOB_STATUS;
    const stopping = !finished && (job.status === 'cancel_requested' || cancelSent(job.jobId));
    let waitingOn: BackgroundJobWaitingOn | undefined;
    if (!finished) {
      if (job.status === 'awaiting_approval') waitingOn = job.waitingOn ?? 'approval';
      else if (isWorkflow) waitingOn = workflowWaitKind(joined.workflowRun);
    }
    let state: JobState = 'running';
    if (finished) state = 'finished';
    else if (stopping) state = 'stopping';
    else if (waitingOn !== undefined) state = 'waiting';
    const name = jobName(job, t, joined.workflowRun);
    const subagent = job.kind === 'subagent';
    const unframed = subagent && !joined.run;
    const resumed = subagent && !!job.run && !!job.subagent && job.run !== job.subagent;
    const hint = unframed ? lookups.subagentHintFor?.(job) : undefined;
    const plainName = !details && !subagent && !isWorkflow ? plainToolName(name, t) : undefined;
    // A restart can reuse the job, but only the exact run frame dates this turn.
    const turnStart =
      resumed && joined.run ? new Date(joined.run.meta.startedAt * 1000).getTime() : NaN;
    const turnKnown = Number.isFinite(turnStart);
    return {
      jobId: job.jobId,
      name,
      headline: subagent ? subagentHeadline(job, joined.run, hint, room) : (plainName ?? name),
      ...(job.service ? { service: true } : {}),
      ...(plainName !== undefined ? { plainName } : {}),
      ...(waitingOn !== undefined ? { waitingOn } : {}),
      ...(isWorkflow ? { workflow: job.workflow ?? '' } : {}),
      stopping,
      finished,
      ...(subagent && finished
        ? { heldSubagentOutcome: heldSubagentOutcomeOf(job.run, joined.run) }
        : {}),
      state,
      subagent,
      ...(hint ? { hint } : {}),
      threadId: job.threadId,
      startedAt: turnKnown ? turnStart : Date.parse(job.startedAt),
      ...(resumed ? { elapsedKind: turnKnown ? 'turnElapsed' : 'jobAge' } : {}),
      depth: 0,
      ...joined,
    };
  });
  const workflows = listed.filter((item) => item.workflow !== undefined);
  const subagents = nest(
    listed.filter((item) => item.subagent),
    new Map(jobs.map((job) => [job.jobId, job.run]))
  );
  const tools = listed.filter((item) => !item.subagent && item.workflow === undefined);
  const groups = [
    { kind: 'workflow' as const, items: workflows },
    { kind: 'subagent' as const, items: subagents },
    { kind: 'tool' as const, items: tools },
  ].filter((group) => group.items.length > 0);
  const items = [...workflows, ...subagents, ...tools];
  const finished = items.every((item) => item.finished);
  const waiting = items.filter((item) => item.state === 'waiting');
  const summary: BackgroundJobsBarModel['summary'] = {
    subagents: subagents.length,
    // Folded bar counts workflows alongside tools (as before the workflow group existed).
    tools:
      tools.filter((item) => !item.service || item.waitingOn !== undefined || item.finished)
        .length + workflows.length,
    waiting: waiting.length,
    ...(waiting.length > 0
      ? {
          waitingKind: waiting.every((item) => item.waitingOn === 'approval')
            ? 'approval'
            : 'waiting',
        }
      : {}),
  };
  const passive = finished ? 0 : (passiveTotal ?? jobs.filter(isPassiveService).length);
  const serviceCount =
    passive + jobs.filter((job) => job.service && job.status === 'awaiting_approval').length;
  let serviceHeading: string | undefined;
  let serviceInventory: BackgroundJobsBarModel['serviceInventory'];
  if (passive > 0) {
    const services = t('mindroomUi.backgroundJobs.serviceCount', { count: passive });
    const work = total - passive;
    const splitCount = (jobs: string) =>
      t('mindroomUi.backgroundJobs.jobsAndServices', { jobs, services });
    serviceInventory = {
      compactHeading:
        work > 0
          ? splitCount(t('mindroomUi.backgroundJobs.compactCount', { count: work }))
          : services,
    };
    serviceHeading =
      work > 0 ? splitCount(t('mindroomUi.backgroundJobs.jobTotal', { count: work })) : services;
  }
  const inventoryHeading =
    serviceHeading && total > jobs.length
      ? t('mindroomUi.backgroundJobs.inventoryShowing', {
          inventory: serviceHeading,
          shown: jobs.length,
        })
      : serviceHeading;
  const model = {
    items,
    groups,
    summary,
    stopAllFailure: t(
      serviceCount > 0
        ? 'mindroomUi.backgroundJobs.stopAllWithServicesFailed'
        : 'mindroomUi.backgroundJobs.stopAllFailed'
    ),
    ...(serviceInventory ? { serviceInventory } : {}),
  };
  if (several) {
    let title: string;
    if (inventoryHeading) title = inventoryHeading;
    else if (finished) {
      const count = jobs.length;
      const failed = items.filter(isFailedJob).length;
      if (failed > 0)
        title = t('mindroomUi.backgroundJobs.jobCountEndedWithFailures', { count, failed });
      else if (items.every(isCompletedJob))
        title = t('mindroomUi.backgroundJobs.jobCountFinished', { count });
      else title = t('mindroomUi.backgroundJobs.jobCountEnded', { count });
    } else if (total > jobs.length)
      title = t('mindroomUi.backgroundJobs.jobCountShowing', { count: total, shown: jobs.length });
    else title = t('mindroomUi.backgroundJobs.jobCount', { count: jobs.length });
    return { title, heading: title, ...model };
  }
  const item = items[0]!;
  const tool = item.headline;
  if (finished) {
    if (isCompletedJob(item)) {
      return {
        title: t('mindroomUi.backgroundJobs.finished', { tool }),
        heading: t('mindroomUi.backgroundJobs.jobTotalFinished', { count: 1 }),
        ...model,
      };
    }
    const title = t('mindroomUi.backgroundJobs.heldStatus', {
      status: heldJobLabel(t, item.heldSubagentOutcome),
      tool,
    });
    return { title, heading: title, ...model };
  }
  const one = {
    heading: inventoryHeading ?? t('mindroomUi.backgroundJobs.jobTotal', { count: 1 }),
    ...model,
  };
  if (item.stopping) return { title: t('mindroomUi.backgroundJobs.stoppingJob', { tool }), ...one };
  if (item.waitingOn !== undefined)
    return { title: t(waitingTitles[item.waitingOn], { tool }), ...one };
  return {
    title: t(
      item.service
        ? 'mindroomUi.backgroundJobs.serviceRunningFor'
        : 'mindroomUi.backgroundJobs.running',
      { tool }
    ),
    ...one,
  };
};
