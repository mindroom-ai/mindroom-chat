import {
  type ButtonHTMLAttributes,
  type CSSProperties,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import classNames from 'classnames';
import { Icon, Icons, Text } from 'folds';
import { IconAlertCircle, IconArrowUpRight, IconMessage } from '@tabler/icons-react';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { useRelativeTime } from '../i18n/useRelativeTime';
import { useLiveClock } from '../lib/hooks/useLiveClock';
import { dateTimeFormat, formatWorkDuration } from '../lib/time';
import { getAiRunCompactModelLabel, getAiRunModelLabel } from '../matrix/protocol/aiRunModelLabel';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { settingsAtom } from '../preferences/settings';
import { useSettingValue } from '../preferences/useSettingValue';
import { RunLogo, runLogoState } from '../subagents/RunLogo';
import { useUsageCells } from '../subagents/runUsage';
import { useAgentProfile } from '../subagents/AgentAvatar';
import { workflowRunCountsLine } from '../messages/workflow-run/workflowRunLabels';
import { useThreadTitle } from '../threads/fork/ThreadForkDivider';
import * as css from './BackgroundJobsBar.css';
import { VisuallyHidden } from './InlineTyping.css';
import { heldJobLabel, type BackgroundJobsBarItem } from './backgroundJobsPresentation';

/**
 * A job's logo: its run's model, else a sub-agent's agent or a tool's terminal, on a tile with a
 * dot that says how it stands. The dot is decoration; the row's words say it too.
 */
export function JobLogo({
  room,
  item,
  small = false,
  dot = true,
  className,
}: {
  room: Room;
  item: BackgroundJobsBarItem;
  small?: boolean;
  dot?: boolean;
  className?: string;
}) {
  const agent = useAgentProfile(room, item.agent ?? '');
  const { heldSubagentOutcome: outcome, run, state } = item;
  return (
    <RunLogo
      model={run?.meta.model}
      agent={agent}
      kind={item.subagent ? 'agent' : 'tool'}
      state={outcome && outcome !== 'ended' && run ? runLogoState(run.meta) : state}
      small={small}
      dot={dot}
      className={className}
    />
  );
}

/** How long the job ran ("38m 12s"), ticking on one shared clock until `endedAt`; readers hear its start. */
function JobElapsed({
  startedAt,
  endedAt,
  kind,
}: {
  startedAt: number;
  endedAt?: number;
  kind: BackgroundJobsBarItem['elapsedKind'];
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const ticked = useLiveClock(endedAt === undefined);
  const started = useRelativeTime(kind ? undefined : startedAt);
  const duration = formatWorkDuration((endedAt ?? ticked) - startedAt, language);
  const caption = kind && t(`mindroomUi.backgroundJobs.${kind}` as const);
  const time =
    kind === 'turnElapsed'
      ? dateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(startedAt)
      : started;
  const start = t('mindroomUi.backgroundJobs.started', { time });
  const elapsed = caption
    ? `${caption} · ${duration}${kind === 'turnElapsed' ? ` · ${start}` : ''}`
    : start;
  return (
    <span className={css.Elapsed} title={caption ? elapsed : undefined}>
      {caption && (
        <span aria-hidden className={css.ElapsedCaption}>
          {caption}
        </span>
      )}
      <span aria-hidden data-job-elapsed>
        {duration}
      </span>
      <span className={VisuallyHidden}>{elapsed}</span>
    </span>
  );
}

/**
 * An icon button, beside Open and Stop, that shows the thread of a job of another conversation
 * than the view's, named for that thread.
 */
function ThreadButton({ room, threadId }: { room: Room; threadId: string }) {
  const { t } = useTranslation();
  const { navigateRoomThread } = useRoomNavigate();
  const title = useThreadTitle(room, threadId, undefined, undefined);
  const label = t('thread.aria.openThread', { title });
  return (
    // eslint-disable-next-line mindroom/no-raw-button -- The thread shortcut owns the Jobs status slot and its half-gap hit area.
    <button
      type="button"
      className={css.IconButton}
      title={label}
      aria-label={label}
      onClick={() => navigateRoomThread(room.roomId, threadId)}
      data-job-thread={threadId}
    >
      <IconMessage size={16} stroke={1.8} aria-hidden />
    </button>
  );
}

/** The folded bar's one job: its title lists it, as several jobs' title does. */
export type FoldedToggle = {
  ref: Ref<HTMLButtonElement>;
  props: ButtonHTMLAttributes<HTMLButtonElement>;
  inlineTyping?: ReactNode;
};

type RowProps = {
  room: Room;
  item: BackgroundJobsBarItem;
  // The view's conversation; a job of another one has a button to its thread.
  viewThreadId: string | null;
  // When an ended job ended, which its time stops at.
  endedAt?: number;
  // Shows the job's run in the Sub-agents panel, from a press anywhere on the row; only for a job
  // whose run the panel has.
  onOpen?: () => void;
  // Opens the approval review dialog for a job waiting for approval.
  onReviewApproval?: (trigger: HTMLElement) => void;
  // Opens the thread with the job's secret request when it is elsewhere.
  onOpenSecretThread?: () => void;
  // The job's Stop, or its Stopping.
  stop: ReactElement | null;
  // The folded bar's one job, on the title line: its title lists it, and Open shows its run.
  folded?: FoldedToggle;
};

/** Open: an icon button that shows the job's run in the Sub-agents panel. */
export function OpenButton({ name, onOpen }: { name: string; onOpen: () => void }) {
  const { t } = useTranslation();
  const label = t('mindroomUi.backgroundJobs.openFor', { name });
  return (
    // eslint-disable-next-line mindroom/no-raw-button -- The title-line Open icon has its own half-gap target for showing the run panel.
    <button
      type="button"
      className={css.IconButton}
      aria-label={label}
      title={label}
      onClick={onOpen}
      data-job-open
    >
      <IconArrowUpRight size={16} stroke={1.8} aria-hidden />
    </button>
  );
}

const waitingLabels = {
  approval: 'mindroomUi.backgroundJobs.waiting',
  secret: 'mindroomUi.backgroundJobs.waitingSecret',
  desktop: 'mindroomUi.backgroundJobs.waitingDesktop',
  user: 'mindroomUi.workflowRun.node.waitingOn.user',
} as const;

/**
 * One listed job on the bar's grid: its title, else its task, as the headline, with at most one
 * pill; under it who, on what model, and what it does now (the tool it calls, then its arguments;
 * a tool job's headline is its tool already). Then its calls, tokens and cost, its time, and its
 * buttons: the thread it runs in when that is not the view's, and Stop. A sub-agent job's title
 * opens its run, from anywhere on the row.
 * Without the usage details (`showUsageDetails`) it shows neither the line under the headline nor
 * the numbers, and a tool job's headline is its tool in plain words.
 * Folded, the bar's one job is this row on its title line: the headline and the rest on one line,
 * the title listing it, and Open beside Stop.
 * Without its run's frames it names the session, not another turn's work.
 */
export function BackgroundJobRow({
  room,
  item,
  viewThreadId,
  endedAt,
  onOpen,
  onReviewApproval,
  onOpenSecretThread,
  stop,
  folded,
}: RowProps) {
  const { t } = useTranslation();
  const details = useSettingValue(settingsAtom, 'showUsageDetails');
  const agent = useAgentProfile(room, item.agent ?? '');
  const meta = item.run?.meta;
  const workflowMeta = item.workflowRun?.meta;
  const model = meta?.model ?? item.hint?.previousModel;
  const fullModel = model && getAiRunModelLabel(model);
  const label = (model && getAiRunCompactModelLabel(model)) ?? fullModel;
  const modelLabel =
    label && item.hint?.previousModel
      ? t('mindroomUi.backgroundJobs.previousModel', { model: label })
      : item.hint?.requestedModel
        ? t('mindroomUi.backgroundJobs.requestedModel', { model: item.hint.requestedModel })
        : label;
  const task = meta?.task?.split('\n', 1)[0];
  const [calls, tokens, cost] = useUsageCells(workflowMeta?.usage ?? meta?.usage);
  const described = meta?.title || task;
  const isWorkflow = item.workflow !== undefined;
  const { headline, heldSubagentOutcome: outcome } = item;
  const failed = outcome === 'failed' || outcome === 'denied';
  const nested = item.depth > 0;
  // A sub-agent names the tool it calls; a tool job's headline is its tool already.
  const tool = item.subagent ? item.activity?.tool : undefined;
  const workflowCounts =
    isWorkflow && workflowMeta ? workflowRunCountsLine(workflowMeta, t) : undefined;
  const doing = workflowCounts ?? item.activity?.preview;
  const waitingLabel =
    !item.stopping && item.waitingOn ? t(waitingLabels[item.waitingOn]) : undefined;
  const desktopHint =
    item.waitingOn === 'desktop' ? t('mindroomUi.backgroundJobs.waitingDesktopHint') : undefined;
  const detail = details && (described || modelLabel || tool || doing);
  const headlineTitle = meta?.task || (item.subagent ? headline : item.name);
  const waitAction = onReviewApproval ?? onOpenSecretThread;
  const waitActionProps = waitAction && {
    'aria-label': t(
      onReviewApproval
        ? 'mindroomUi.backgroundJobs.reviewApprovalFor'
        : 'mindroomUi.backgroundJobs.openSecretFor',
      { tool: headline }
    ),
    'data-job-review-approval': onReviewApproval ? '' : undefined,
    'data-job-open-secret': onOpenSecretThread ? '' : undefined,
    onClick: (event: MouseEvent<HTMLButtonElement>) => waitAction(event.currentTarget),
  };
  const actionableRow = !folded && !onOpen && !!waitActionProps;
  const pillIsButton = !actionableRow && !!waitActionProps;
  let title: ReactNode = (
    <span className={css.Task} title={headlineTitle} dir="auto">
      {headline}
    </span>
  );
  if (folded) {
    title = (
      // eslint-disable-next-line mindroom/no-raw-button -- The headline opens the job list from its text lane and tracks focus across folding.
      <button
        ref={folded.ref}
        type="button"
        className={classNames(css.Task, css.FoldedToggle)}
        title={headlineTitle}
        dir="auto"
        {...folded.props}
      >
        {headline}
      </button>
    );
  } else if (onOpen) {
    title = (
      // eslint-disable-next-line mindroom/no-raw-button -- The job title opens the run from the whole row without covering the separate status actions.
      <button
        type="button"
        className={classNames(css.Task, css.RowOpen)}
        title={headlineTitle}
        aria-label={t('mindroomUi.backgroundJobs.openFor', { name: headline })}
        onClick={onOpen}
        data-job-open
        dir="auto"
      >
        {headline}
      </button>
    );
  } else if (actionableRow) {
    title = (
      // eslint-disable-next-line mindroom/no-raw-button -- The headline opens the waiting request across the whole row when the badge is passive.
      <button
        type="button"
        className={classNames(css.Task, css.RowOpen)}
        title={waitActionProps['aria-label']}
        {...waitActionProps}
        dir="auto"
      >
        {headline}
      </button>
    );
  }
  const openAction = folded && onOpen && <OpenButton name={headline} onOpen={onOpen} />;
  const threadAction = item.threadId !== null && item.threadId !== viewThreadId && (
    <ThreadButton room={room} threadId={item.threadId} />
  );
  const Element = folded ? 'div' : 'li';
  return (
    <Element
      className={classNames(folded ? css.Folded : css.Job, nested && css.Nested)}
      style={nested ? ({ '--job-depth': item.depth } as CSSProperties) : undefined}
      data-job-kind={isWorkflow ? 'workflow' : item.subagent ? 'subagent' : 'tool'}
      data-job-depth={item.depth}
      data-job-folded={folded ? '' : undefined}
      data-job-annotated-time={item.elapsedKind && Number.isFinite(item.startedAt) ? '' : undefined}
      data-job-three-actions={openAction && threadAction && stop ? '' : undefined}
      data-job-actionable={actionableRow ? '' : undefined}
      data-job-reviewable={actionableRow && onReviewApproval ? '' : undefined}
    >
      {folded?.inlineTyping}
      <JobLogo room={room} item={item} small={nested || !!folded} />
      <span className={folded ? css.FoldedText : css.JobText}>
        <span className={css.Headline}>
          {title}
          {item.elapsedKind && (
            <Text as="span" className={css.Resumed} size="T200" priority="300">
              {t('mindroomUi.backgroundJobs.resumed')}
            </Text>
          )}
          {item.service && item.state === 'running' && (
            <Text as="span" size="T200" priority="300" truncate>
              {t('mindroomUi.backgroundJobs.serviceRunning')}
            </Text>
          )}
          {waitingLabel &&
            (pillIsButton ? (
              // eslint-disable-next-line mindroom/no-raw-button -- The warning badge opens the waiting request from its own status slot when the headline does not.
              <button
                type="button"
                className={classNames(css.Pill.waiting, css.PillButton)}
                title={waitActionProps['aria-label']}
                {...waitActionProps}
              >
                <span className={css.PillIcon}>
                  <IconAlertCircle size={14} stroke={1.8} aria-hidden />
                </span>
                <span className={css.PillText}>{waitingLabel}</span>
              </button>
            ) : (
              <span
                className={classNames(css.Pill.waiting, desktopHint && css.PillHint)}
                title={desktopHint ?? waitingLabel}
              >
                <span className={css.PillIcon}>
                  <IconAlertCircle size={14} stroke={1.8} aria-hidden />
                </span>
                <span className={css.PillText}>{waitingLabel}</span>
                {desktopHint && <span className={VisuallyHidden}>{` ${desktopHint}`}</span>}
              </span>
            ))}
          {item.finished && (
            <span
              className={failed ? css.Pill.failed : css.Pill.ended}
              data-job-done={outcome === undefined || outcome === 'completed' ? '' : undefined}
            >
              {heldJobLabel(t, outcome)}
            </span>
          )}
          {item.stopping && (
            // Its Stop's place says so to screen readers.
            <span className={css.Pill.stopping} aria-hidden>
              {t('mindroomUi.backgroundJobs.stopping')}
            </span>
          )}
        </span>
        {detail && (
          <span className={css.Detail}>
            {described && meta && (
              <span className={css.Name} title={agent.name}>
                {agent.name}
              </span>
            )}
            {modelLabel && (
              <span className={css.Model} title={meta ? fullModel : modelLabel} data-job-model>
                {modelLabel}
              </span>
            )}
            {(tool || doing) && (
              <span className={css.Activity} data-job-activity>
                {tool && <span className={css.ToolName}>{tool}</span>}
                {tool && doing && ' '}
                {doing && <span className={css.Preview}>{doing}</span>}
              </span>
            )}
          </span>
        )}
        {folded && (
          <span className={css.Chevron} aria-hidden>
            <Icon src={Icons.ChevronTop} size="100" />
          </span>
        )}
      </span>
      {details &&
        [calls, tokens, cost].map((cell, index) => (
          <span
            // The columns are fixed: calls, tokens, cost.
            // eslint-disable-next-line react/no-array-index-key
            key={index}
            className={css.Stat}
            title={cell?.title}
            data-job-stat={['calls', 'tokens', 'cost'][index]}
          >
            {cell?.text}
          </span>
        ))}
      {Number.isFinite(item.startedAt) ? (
        <JobElapsed startedAt={item.startedAt} endedAt={endedAt} kind={item.elapsedKind} />
      ) : (
        <span className={css.Elapsed} />
      )}
      <span className={folded ? css.FoldedActions : css.Actions}>
        {openAction}
        {threadAction}
        {stop}
      </span>
    </Element>
  );
}
