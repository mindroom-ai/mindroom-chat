import { useId, useRef } from 'react';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { ownDirectionLine } from '../../ui/directional';
import { useRevealOnOpen } from '../../ui/disclosureReveal';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../../ui/manualExpansionState';
import { WorkflowRunCard } from './WorkflowRunCard';
import { workflowRunShelfLine, workflowRunStatusLabel } from './workflowRunLabels';
import type { WorkflowRunShelfGroup } from './workflowRunShelves';
import * as css from './WorkflowRunCard.css';

const DOT_LIMIT = 8;

export function WorkflowRunShelf({
  group,
  roomId,
  threadId,
  readOnly,
}: {
  group: WorkflowRunShelfGroup;
  roomId: string;
  threadId?: string;
  readOnly?: boolean;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const { members, summary } = group;
  const [open, setOpen] = usePersistedDisclosure(
    `${DISCLOSURE_KEY_PREFIX}workflow-shelf:${members[0].eventId}`
  );
  const panelId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const armReveal = useRevealOnOpen(open, toggleRef, panelRef);
  return (
    <section className={css.Surface} data-workflow-run-shelf="" data-message-disclosure="">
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
        <span className={css.HeaderText}>
          <span className={css.DotRow} aria-hidden="true">
            {members.slice(0, DOT_LIMIT).map(({ eventId, status }) => (
              <span key={eventId} className={css.FinishedDot[status]} />
            ))}
            {members.length > DOT_LIMIT && (
              <span className={css.Pill}>+{members.length - DOT_LIMIT}</span>
            )}
          </span>
          <span className={css.HeaderLine}>
            {t('mindroomUi.workflowRun.shelf.count', { count: members.length })}
          </span>
          <span className={css.Subtitle} {...ownDirectionLine}>
            {workflowRunShelfLine(summary, t, language)}
          </span>
        </span>
        <span className={css.StatusPill[summary.status]}>
          {summary.status === 'completed'
            ? t('mindroomUi.workflowRun.shelf.allDone')
            : workflowRunStatusLabel(summary.status, t)}
        </span>
        <Icon size="50" src={open ? Icons.ChevronTop : Icons.ChevronBottom} aria-hidden />
      </button>
      <div ref={panelRef} id={panelId} hidden={!open} className={css.ShelfBody}>
        {open &&
          members.map(({ eventId, record }) => (
            <WorkflowRunCard
              key={eventId}
              eventId={eventId}
              card={record.card}
              roomId={roomId}
              threadId={threadId ?? record.threadId}
              sender={record.sender}
              updatedAt={record.receivedAt}
              readOnly={readOnly}
              nested
            />
          ))}
      </div>
    </section>
  );
}
