import { useCallback, useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'jotai';
import { Icon, Icons, Text } from 'folds';
import classNames from 'classnames';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { localDigits } from '../../lib/localDigits';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomOptionally } from '../../matrix/hooks/useRoom';
import type { WorkflowRunCounts } from '../../matrix/protocol/workflowFrame';
import type { WorkflowRunCard as WorkflowRunCardData } from '../../matrix/protocol/workflowRunContent';
import { openWorkflowRunPanel } from '../../navigation/workflowPanel';
import { ownDirectionBlock, ownDirectionLine } from '../../ui/directional';
import { useRevealOnOpen } from '../../ui/disclosureReveal';
import { KitButton } from '../../ui/kit/Button';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../../ui/manualExpansionState';
import { VisuallyHidden } from '../question/QuestionCard.css';
import { getWorkflowRunStore, selectWorkflowRun, useWorkflowRun } from '../live/workflowRunStore';
import {
  WORKFLOW_FINISHED_GLYPH,
  isFinishedWorkflowStatus,
  workflowRunFailedSteps,
  workflowRunHeading,
  workflowRunReceiptLine,
  workflowRunStatusLabel,
} from './workflowRunLabels';
import {
  hasWorkflowRunBadges,
  WorkflowPhasesDisclosure,
  WorkflowRunBadges,
  WorkflowRunControls,
  WorkflowRunDescription,
  WorkflowRunLiveStatus,
  WorkflowRunMetrics,
  WorkflowRunTitleBadges,
} from './WorkflowRunSummary';
import * as css from './WorkflowRunCard.css';

function WorkflowRunProgress({ counts, heading }: { counts: WorkflowRunCounts; heading: string }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const { completed, running, waiting, queued } = counts;
  const failed = workflowRunFailedSteps(counts);
  const total = completed + failed + running + waiting + queued;
  if (total === 0) return null;
  const segments = { completed, failed, running, waiting };
  return (
    <div
      className={css.Progress}
      data-workflow-run-progress=""
      role="progressbar"
      aria-label={heading}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={completed}
      aria-valuetext={t('mindroomUi.workflowRun.group.steps', {
        count: total,
        progress: localDigits(`${completed}/${total}`, language),
      })}
    >
      {(Object.keys(segments) as (keyof typeof segments)[]).map((status) =>
        segments[status] > 0 ? (
          <span
            key={status}
            className={css.ProgressSegment[status]}
            style={{ inlineSize: `${(segments[status] / total) * 100}%` }}
            aria-hidden="true"
          />
        ) : null
      )}
    </div>
  );
}

type WorkflowRunCardProps = {
  card: WorkflowRunCardData;
  roomId: string;
  threadId?: string | null;
  eventId?: string;
  sender?: string;
  updatedAt?: number;
  readOnly?: boolean;
  nested?: boolean;
};

/** Renders a workflow run's durable notice card, overlaid with live ephemeral frames when newer. */
export function WorkflowRunCard({
  card,
  roomId,
  threadId = null,
  eventId,
  sender,
  updatedAt,
  readOnly = false,
  nested = false,
}: WorkflowRunCardProps) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const mx = useMatrixClient();
  const jotaiStore = useStore();
  const displayedRoom = useRoomOptionally();
  const room = mx.getRoom(roomId);
  const stored = useWorkflowRun(roomId, card.run);
  const observedAt = useRef(Date.now());
  const cardObservedAt = updatedAt ?? observedAt.current;
  const [open, setOpen] = usePersistedDisclosure(
    `${DISCLOSURE_KEY_PREFIX}workflow-receipt:${eventId ?? card.run}`
  );
  const panelId = useId();
  const toggleId = `${panelId}-toggle`;
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const armReveal = useRevealOnOpen(open, toggleRef, panelRef);

  const publishCard = useCallback(() => {
    getWorkflowRunStore(mx).showCard(roomId, sender ?? '', card, cardObservedAt, threadId);
  }, [card, cardObservedAt, mx, roomId, sender, threadId]);
  useEffect(publishCard, [publishCard]);

  const view = selectWorkflowRun(stored?.live, {
    sender: sender ?? '',
    card,
    receivedAt: cardObservedAt,
    threadId,
  })!;
  const { status } = view;
  const finished = isFinishedWorkflowStatus(status);
  const heading = workflowRunHeading(view, t);
  const phases = view.graph?.phases.length ? view.graph.phases : card.phases;
  const graphButton =
    view.graph && (!displayedRoom || displayedRoom.roomId === roomId) ? (
      <KitButton
        type="button"
        size="sm"
        tone="primary"
        fill="Soft"
        className={css.GraphAction}
        onClick={() => {
          publishCard();
          openWorkflowRunPanel(jotaiStore, roomId, card.run, threadId);
        }}
      >
        <Text as="span" size="B300">{t('mindroomUi.workflowRun.graph')}</Text>
      </KitButton>
    ) : null;

  const footerGraph = !finished && graphButton;
  const controls = room ? (
    <WorkflowRunControls
      room={room}
      run={card.run}
      view={view}
      jobId={card.jobId}
      threadId={threadId}
      readOnly={readOnly}
      leading={footerGraph}
    />
  ) : (
    footerGraph && <div className={css.Actions}>{footerGraph}</div>
  );
  const footer = (
    <div className={css.CardFooter}>
      <WorkflowRunMetrics view={view} />
      {controls}
    </div>
  );
  const phaseDisclosure = <WorkflowPhasesDisclosure phases={phases} />;
  const subtitle = finished ? workflowRunReceiptLine(view, t, language) : undefined;

  return (
    <section
      className={finished ? (nested ? css.Nested : css.Surface) : css.Card}
      aria-label={heading}
      data-message-disclosure=""
      data-workflow-run-card={card.run}
      data-workflow-run-status={status}
    >
      {finished ? (
        <>
          <div className={css.ReceiptHeader}>
            <button
              id={toggleId}
              ref={toggleRef}
              className={css.Toggle}
              type="button"
              data-message-disclosure-toggle=""
              aria-expanded={open}
              aria-controls={panelId}
              onClick={() => {
                if (!open) armReveal();
                setOpen(!open);
              }}
            >
              <span className={css.StatusGlyph[status]} aria-hidden="true">
                {WORKFLOW_FINISHED_GLYPH[status]}
              </span>
              <span className={VisuallyHidden}>{workflowRunStatusLabel(status, t)}</span>
              <span className={css.HeaderText}>
                <span className={css.ReceiptTitle} title={heading} {...ownDirectionLine}>
                  {heading}
                </span>
                <span
                  className={classNames(
                    css.Subtitle,
                    subtitle?.error === 'failed' && css.CriticalText,
                    subtitle?.error === 'interrupted' && css.InterruptedText
                  )}
                  {...ownDirectionLine}
                >
                  {subtitle?.text}
                </span>
              </span>
              <Icon size="50" src={open ? Icons.ChevronTop : Icons.ChevronBottom} aria-hidden />
            </button>
            {graphButton}
            {graphButton && (
              // The end gutter activates the same toggle without overlaying Graph or adding a stop.
              // eslint-disable-next-line jsx-a11y/label-has-associated-control -- The button names itself.
              <label className={css.ReceiptGutter} htmlFor={toggleId} aria-hidden="true" />
            )}
          </div>
          <div ref={panelRef} id={panelId} hidden={!open}>
            <div className={css.Body}>
              {hasWorkflowRunBadges(view) && (
                <div className={css.Row}>
                  <WorkflowRunBadges view={view} />
                </div>
              )}
              <WorkflowRunDescription description={view.description} />
              {view.error && (
                <Text size="T200" className={css.ErrorLine} {...ownDirectionBlock}>
                  {view.error}
                </Text>
              )}
              {phaseDisclosure}
              {footer}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className={css.LiveHeader}>
            <WorkflowRunTitleBadges heading={heading} view={view} />
          </div>
          <WorkflowRunDescription description={view.description} clamp />
          <WorkflowRunLiveStatus view={view} compact />
          <WorkflowRunProgress counts={view.counts} heading={heading} />
          {phaseDisclosure}
          {footer}
        </>
      )}
    </section>
  );
}
