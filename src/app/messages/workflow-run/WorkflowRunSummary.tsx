import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { atom, type PrimitiveAtom, useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { Icon, Icons, Text } from 'folds';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { useLiveClock } from '../../lib/hooks/useLiveClock';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { usePowerLevels } from '../../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../../matrix/hooks/useRoomPermissions';
import { MINDROOM_BACKGROUND_JOB_CANCEL_EVENT } from '../../matrix/protocol/backgroundJobsContract';
import { isLiveWorkflowRunStatus } from '../../matrix/protocol/workflowFrame';
import { sendWorkflowRunResume } from '../../matrix/protocol/workflowRunContent';
import { stopBackgroundJobs } from '../../matrix/send/cancelBackgroundJob';
import { useSentCancels } from '../../matrix/state/sentCancels';
import { ownDirectionBlock, ownDirectionLine } from '../../ui/directional';
import { useDetailsRevealOnOpen } from '../../ui/disclosureReveal';
import { KitButton } from '../../ui/kit/Button';
import { canActOnWorkflowRun, type WorkflowRunView } from '../live/workflowRunStore';
import * as questionCss from '../question/QuestionCard.css';
import {
  workflowRunLiveStatus,
  workflowRunMetricParts,
  workflowRunStatusLabel,
} from './workflowRunLabels';
import * as css from './WorkflowRunCard.css';

const RESUME_TIMEOUT_MS = 15_000;
type ResumeRequest = { id: symbol; state: 'pending' | 'expired' | 'failed' };
// The receipt can unmount while the Graph controls for the same run are still available.
const pendingResumes = new WeakMap<
  MatrixClient,
  PrimitiveAtom<ReadonlyMap<string, ResumeRequest>>
>();
const pendingResumesFor = (client: MatrixClient) => {
  const pending = pendingResumes.get(client) ?? atom<ReadonlyMap<string, ResumeRequest>>(new Map());
  pendingResumes.set(client, pending);
  return pending;
};

export const useCanCancelBackgroundJob = (room: Room, readOnly = false): boolean => {
  const viewerId = useMatrixClient().getUserId();
  const permissions = useRoomPermissions(useRoomCreators(room), usePowerLevels(room));
  return (
    !readOnly && !!viewerId && permissions.event(MINDROOM_BACKGROUND_JOB_CANCEL_EVENT, viewerId)
  );
};

type WorkflowRunControlsProps = {
  room: Room;
  run: string;
  view?: Pick<WorkflowRunView, 'status' | 'attempt' | 'requester' | 'sender' | 'live'>;
  jobId: string | null;
  threadId: string | null;
  readOnly?: boolean;
  leading?: ReactNode;
  onError?: (error: string | null) => void;
};

/** Stop and Resume/Run again controls shared by the workflow run card and side panel. */
export function WorkflowRunControls(props: WorkflowRunControlsProps) {
  const { room, run, view } = props;
  const status = view?.status ?? 'starting';
  const actionState = isLiveWorkflowRunStatus(status) ? 'live' : status;
  return (
    <WorkflowRunAttemptControls
      key={`${room.roomId}:${run}:${actionState}:${view?.attempt ?? 1}:${view?.requester ?? ''}`}
      {...props}
    />
  );
}

function WorkflowRunAttemptControls({
  room,
  run,
  view,
  jobId,
  threadId,
  readOnly = false,
  leading,
  onError,
}: WorkflowRunControlsProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const viewerId = mx.getUserId();
  const canCancel = useCanCancelBackgroundJob(room, readOnly);
  const sentCancels = useSentCancels(room.roomId);
  const [confirmingRunAgain, setConfirmingRunAgain] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const runAgainRef = useRef<HTMLButtonElement | null>(null);
  const cancelRunAgainRef = useRef<HTMLButtonElement | null>(null);
  const focusTargetRef = useRef<'cancel' | 'trigger' | null>(null);

  const status = view?.status ?? 'starting';
  const isLive = isLiveWorkflowRunStatus(status);
  const stopping = isLive && !!jobId && sentCancels.has(jobId);
  const pending = pendingResumesFor(mx);
  const resumeKey = JSON.stringify([viewerId, room.roomId, run, view?.attempt ?? 1]);
  const resumeRequest = useMemo(
    () => selectAtom(pending, (requests) => requests.get(resumeKey)),
    [pending, resumeKey]
  );
  const resuming = useAtomValue(resumeRequest, { store: appJotaiStore })?.state === 'pending';

  const setError = onError ?? setActionError;

  const active = !readOnly && canActOnWorkflowRun(view, viewerId, room);
  const showStop = active && isLive && !!jobId && canCancel;
  const canResume = active && !isLive && viewerId && view?.requester === viewerId;
  const resumeMode = canResume ? (status === 'completed' ? 'runAgain' : 'resume') : null;
  useLayoutEffect(() => {
    if (!resumeMode) return undefined;
    return appJotaiStore.sub(resumeRequest, () => {
      const state = appJotaiStore.get(resumeRequest)?.state;
      if (state === 'failed') setError(t('activity.actions.failed'));
      else if (state === 'pending') setError(null);
    });
  }, [resumeMode, resumeRequest, setError, t]);

  useEffect(() => {
    if (focusTargetRef.current === 'cancel' && confirmingRunAgain && !resuming) {
      focusTargetRef.current = null;
      cancelRunAgainRef.current?.focus();
    } else if (
      focusTargetRef.current === 'trigger' &&
      !confirmingRunAgain &&
      resumeMode === 'runAgain'
    ) {
      focusTargetRef.current = null;
      runAgainRef.current?.focus();
    }
  }, [confirmingRunAgain, resumeMode, resuming]);

  const dismissConfirm = () => {
    focusTargetRef.current = 'trigger';
    setConfirmingRunAgain(false);
  };

  const stop = async () => {
    if (!jobId || stopping || !canActOnWorkflowRun(view, mx.getUserId(), room)) return;
    setError(null);
    if (!(await stopBackgroundJobs(mx, room, threadId, { jobId }, [jobId])))
      setError(t('activity.actions.failed'));
  };
  const resume = async () => {
    const { get, set } = appJotaiStore;
    if (
      !canResume ||
      viewerId !== mx.getUserId() ||
      !canActOnWorkflowRun(view, viewerId, room) ||
      get(pending).get(resumeKey)?.state === 'pending'
    )
      return;
    const id = Symbol();
    set(pending, (prev) => new Map(prev).set(resumeKey, { id, state: 'pending' }));
    const update = (state?: ResumeRequest['state']) => {
      const requests = get(pending);
      if (requests.get(resumeKey)?.id !== id) return false;
      const next = new Map(requests);
      if (state) next.set(resumeKey, { id, state });
      else next.delete(resumeKey);
      set(pending, next);
      return true;
    };
    let sent = false;
    // Reopen after timeout without forgetting which unresolved send was the latest.
    const timer = window.setTimeout(() => update(sent ? undefined : 'expired'), RESUME_TIMEOUT_MS);
    try {
      await sendWorkflowRunResume(mx, room, threadId, run);
      sent = true;
      if (get(pending).get(resumeKey)?.state === 'expired') update();
    } catch {
      window.clearTimeout(timer);
      // Hidden shelves retain the sender's local state but disconnect its subscription.
      if (update('failed') && !onError) setActionError(t('activity.actions.failed'));
      update();
    }
  };

  const buttons = (
    <>
      {leading}
      {showStop && (
        <KitButton
          type="button"
          size="sm"
          tone="critical"
          fill="Soft"
          className={css.ActionButton}
          disabled={stopping}
          onClick={() => void stop()}
        >
          <Text as="span" size="B300">
            {stopping ? t('mindroomUi.workflowRun.stopping') : t('mindroomUi.workflowRun.stop')}
          </Text>
        </KitButton>
      )}
      {resumeMode === 'runAgain' && confirmingRunAgain && !resuming ? (
        <div
          className={css.Row}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            dismissConfirm();
          }}
        >
          <KitButton
            type="button"
            size="sm"
            tone="primary"
            fill="Soft"
            className={css.ActionButton}
            onClick={() => {
              focusTargetRef.current = null;
              setConfirmingRunAgain(false);
              void resume();
            }}
          >
            <Text as="span" size="B300">
              {t('mindroomUi.workflowRun.confirmRunAgain')}
            </Text>
          </KitButton>
          <KitButton
            ref={cancelRunAgainRef}
            type="button"
            size="sm"
            tone="neutral"
            fill="Soft"
            className={css.ActionButton}
            onClick={dismissConfirm}
          >
            <Text as="span" size="B300">
              {t('mindroomUi.workflowRun.cancel')}
            </Text>
          </KitButton>
        </div>
      ) : (
        resumeMode && (
          <KitButton
            ref={resumeMode === 'runAgain' ? runAgainRef : undefined}
            type="button"
            size="sm"
            tone="neutral"
            fill="Soft"
            className={css.ActionButton}
            disabled={resuming}
            onClick={() => {
              if (resumeMode === 'runAgain') {
                focusTargetRef.current = 'cancel';
                setConfirmingRunAgain(true);
              } else {
                void resume();
              }
            }}
          >
            <Text as="span" size="B300">
              {resuming
                ? t('mindroomUi.workflowRun.starting')
                : resumeMode === 'runAgain'
                  ? t('mindroomUi.workflowRun.runAgain')
                  : t('mindroomUi.workflowRun.resume')}
            </Text>
          </KitButton>
        )
      )}
    </>
  );

  if (onError) return buttons;
  return (
    <>
      {(leading || showStop || resumeMode) && <div className={css.Actions}>{buttons}</div>}
      {actionError && (
        <Text role="alert" size="T200" className={`${questionCss.Failed} ${css.ActionError}`}>
          {actionError}
        </Text>
      )}
    </>
  );
}

type RunBadgesView = Pick<WorkflowRunView, 'name' | 'title' | 'status' | 'attempt' | 'large'>;

const workflowSlug = (view?: RunBadgesView) =>
  view?.title && view.name !== view.title ? view.name : undefined;

export const hasWorkflowRunBadges = (view: RunBadgesView): boolean =>
  Boolean(workflowSlug(view)) || view.attempt > 1 || view.large;

export function WorkflowRunBadges({
  view,
  showRunBadges = true,
}: {
  view?: RunBadgesView;
  showRunBadges?: boolean;
}) {
  const { t } = useTranslation();
  const slug = workflowSlug(view);
  return (
    <>
      {slug && (
        <span className={css.Slug} title={slug} {...ownDirectionLine}>
          {slug}
        </span>
      )}
      {showRunBadges && view && view.attempt > 1 && (
        <span className={css.Pill}>
          {t('mindroomUi.workflowRun.attempt', { number: view.attempt })}
        </span>
      )}
      {showRunBadges && view?.large && (
        <span className={css.Pill}>{t('mindroomUi.workflowRun.largeRun')}</span>
      )}
    </>
  );
}

export function WorkflowRunTitleBadges({
  heading,
  view,
  asHeading = false,
}: {
  heading: string;
  view?: RunBadgesView;
  asHeading?: boolean;
}) {
  const { t } = useTranslation();
  const badges = <WorkflowRunBadges view={view} showRunBadges={!asHeading} />;
  return (
    <>
      {asHeading ? (
        <>
          <Text as="h2" size="H4" truncate {...ownDirectionLine}>
            {heading}
          </Text>
          {badges}
        </>
      ) : (
        <div className={css.LiveIdentity}>
          <span className={css.LiveHeadline}>
            <span
              className={
                view?.status === 'waiting'
                  ? css.LiveStatusDot.waiting
                  : `${css.LiveStatusDot.active} ${css.Pulse}`
              }
              aria-hidden="true"
            />
            <span className={css.Title} title={heading} {...ownDirectionBlock}>
              {heading}
            </span>
          </span>
          {badges}
        </div>
      )}
      {view && (
        <span className={css.StatusPill[view.status]}>
          {workflowRunStatusLabel(view.status, t)}
        </span>
      )}
    </>
  );
}

export function WorkflowPhasesDisclosure({ phases }: { phases: readonly string[] }) {
  const { t } = useTranslation();
  const detailsRef = useDetailsRevealOnOpen();
  if (!phases.length) return null;
  return (
    <details ref={detailsRef} className={css.PhasesDetails}>
      <summary className={css.PhasesSummary}>
        <Icon size="50" src={Icons.ChevronBottom} className={css.PhasesChevron} aria-hidden />
        {t('mindroomUi.workflowRun.phases', { count: phases.length })}
      </summary>
      <ul className={css.Phases}>
        {phases.map((phase, index) => (
          <li key={index} className={css.Pill} title={phase} {...ownDirectionLine}>
            {phase}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function WorkflowRunDescription({
  description,
  clamp,
}: {
  description?: string;
  clamp?: boolean;
}) {
  if (!description) return null;
  return (
    <Text
      size="T200"
      priority="300"
      className={clamp ? css.ClampedSummaryText : css.SummaryText}
      {...ownDirectionBlock}
    >
      {description}
    </Text>
  );
}

export function WorkflowRunLiveStatus({
  view,
  compact,
}: {
  view: WorkflowRunView;
  compact?: boolean;
}) {
  const liveStatus = workflowRunLiveStatus(view);
  if (!liveStatus) return null;
  const tone = view.status === 'waiting' ? 'waiting' : 'active';
  return (
    <div className={css.LiveStatus[tone]} data-workflow-live-status="true">
      {!compact && <span className={css.LiveStatusDot[tone]} aria-hidden="true" />}
      <Text
        as="span"
        size="T200"
        className={compact ? css.ClampedSummaryText : css.SummaryText}
        {...ownDirectionBlock}
      >
        {liveStatus}
      </Text>
    </div>
  );
}

export function WorkflowRunMetrics({
  view,
  now,
  leading,
}: {
  view: Pick<WorkflowRunView, 'counts' | 'usage' | 'startedAt' | 'endedAt' | 'status'>;
  now?: number;
  leading?: ReactNode;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const isLive = isLiveWorkflowRunStatus(view.status);
  const ticked = useLiveClock(isLive && now === undefined);
  const { counts, ...parts } = workflowRunMetricParts(
    view,
    t,
    language,
    isLive ? (now ?? ticked) : null
  );
  const metrics = {
    counts,
    reused:
      view.counts.cached > 0 && t('mindroomUi.workflowRun.reused', { count: view.counts.cached }),
    ...parts,
  };
  return (
    <div className={css.Metrics}>
      {leading}
      {Object.entries(metrics).map(
        ([key, text]) =>
          text && (
            <span key={key} className={css.Metric}>
              {key !== 'counts' && (
                <span className={css.Muted} aria-hidden="true">
                  ·
                </span>
              )}
              <span
                className={key === 'failed' ? css.CriticalText : css.Muted}
                {...ownDirectionLine}
              >
                {text}
              </span>
            </span>
          )
      )}
    </div>
  );
}
