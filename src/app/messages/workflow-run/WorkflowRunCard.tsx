import { useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'jotai';
import { Button, Icon, Icons, Text } from 'folds';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomOptionally } from '../../matrix/hooks/useRoom';
import type { WorkflowRunCard as WorkflowRunCardData } from '../../matrix/protocol/workflowRunContent';
import { openWorkflowRunPanel } from '../../navigation/workflowPanel';
import { ownDirectionBlock, ownDirectionLine } from '../../ui/directional';
import { useRevealOnOpen } from '../../ui/disclosureReveal';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../../ui/manualExpansionState';
import * as disclosure from '../../ui/styles/MessageDisclosure.css';
import { VisuallyHidden } from '../question/QuestionCard.css';
import { getWorkflowRunStore, selectWorkflowRun, useWorkflowRun } from '../live/workflowRunStore';
import {
  WORKFLOW_FINISHED_GLYPH,
  isFinishedWorkflowStatus,
  workflowRunHeading,
  workflowRunReceiptLine,
  workflowRunStatusLabel,
} from './workflowRunLabels';
import {
  WorkflowPhasesDisclosure,
  WorkflowRunBadges,
  WorkflowRunControls,
  WorkflowRunDescription,
  WorkflowRunLiveStatus,
  WorkflowRunMetrics,
  WorkflowRunTitleBadges,
} from './WorkflowRunSummary';
import * as css from './WorkflowRunCard.css';

export type WorkflowRunCardProps = {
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
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const armReveal = useRevealOnOpen(open, toggleRef, panelRef);

  useEffect(() => {
    getWorkflowRunStore(mx).showCard(roomId, sender ?? '', card, cardObservedAt, threadId);
  }, [card, cardObservedAt, mx, roomId, sender, threadId]);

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
      <Button
        type="button"
        size="300"
        variant="Primary"
        fill="Soft"
        className={finished ? css.GraphAction : undefined}
        onClick={() => {
          getWorkflowRunStore(mx).showCard(roomId, sender ?? '', card, cardObservedAt, threadId);
          openWorkflowRunPanel(jotaiStore, roomId, card.run, threadId);
        }}
      >
        <Text size="B300">{t('mindroomUi.workflowRun.graph')}</Text>
      </Button>
    ) : null;

  const controls = room ? (
    <WorkflowRunControls
      room={room}
      run={card.run}
      view={view}
      jobId={card.jobId}
      threadId={threadId}
      readOnly={readOnly}
      leading={finished ? null : graphButton}
    />
  ) : (
    !finished && graphButton && <div className={css.Row}>{graphButton}</div>
  );
  const metrics = <WorkflowRunMetrics view={view} />;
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
              ref={toggleRef}
              className={css.Toggle}
              type="button"
              aria-expanded={open}
              aria-controls={panelId}
              onClick={() => {
                if (!open) armReveal();
                setOpen(!open);
              }}
            >
              <span className={css.StatusPill[status]} aria-hidden="true">
                {WORKFLOW_FINISHED_GLYPH[status]}
              </span>
              <span className={VisuallyHidden}>{workflowRunStatusLabel(status, t)}</span>
              <span className={css.HeaderText}>
                <span className={css.HeaderLine} title={heading} {...ownDirectionLine}>
                  {heading}
                </span>
                <span
                  className={[
                    css.Subtitle,
                    subtitle?.error === 'failed' && css.CriticalText,
                    subtitle?.error === 'interrupted' && css.InterruptedText,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  {...ownDirectionLine}
                >
                  {subtitle?.text}
                </span>
              </span>
              <Icon size="50" src={open ? Icons.ChevronTop : Icons.ChevronBottom} aria-hidden />
            </button>
            {graphButton}
          </div>
          <div ref={panelRef} id={panelId} hidden={!open}>
            <div className={`${disclosure.Body} ${css.Body}`}>
              <div className={css.Row}>
                <WorkflowRunBadges view={view} />
              </div>
              <WorkflowRunDescription description={view.description} />
              {view.error && (
                <Text size="T200" className={css.ErrorLine} {...ownDirectionBlock}>
                  {view.error}
                </Text>
              )}
              {phaseDisclosure}
              {metrics}
              {controls}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className={css.Row}>
            <span
              className={
                status === 'waiting'
                  ? css.LiveStatusDot.waiting
                  : `${css.LiveStatusDot.active} ${css.Pulse}`
              }
              aria-hidden="true"
            />
            <WorkflowRunTitleBadges heading={heading} view={view} showRunBadges />
          </div>
          <WorkflowRunDescription description={view.description} clamp />
          <WorkflowRunLiveStatus view={view} clamp hideDot />
          {phaseDisclosure}
          {metrics}
          {controls}
        </>
      )}
    </section>
  );
}
