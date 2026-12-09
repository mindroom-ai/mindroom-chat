import {
  Activity,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { ownDirectionBlock, ownDirectionLine } from '../../ui/directional';
import { useRevealOnOpen } from '../../ui/disclosureReveal';
import {
  DISCLOSURE_KEY_PREFIX,
  ManualExpansionStateContext,
  rememberManualExpansionState,
} from '../../ui/manualExpansionState';
import { WorkflowRunCard } from './WorkflowRunCard';
import { workflowRunShelfLine, workflowRunStatusLabel } from './workflowRunLabels';
import type { WorkflowRunShelfGroup } from './workflowRunShelves';
import * as css from './WorkflowRunCard.css';

const DOT_LIMIT = 8;

const readLatestShelfOpen = (
  state: ReadonlyMap<string, boolean> | undefined,
  keys: readonly string[]
): boolean => {
  if (!state) return false;
  let hasOpen = false;
  let hasClosed = false;
  for (const key of keys) {
    const value = state.get(key);
    if (value === true) hasOpen = true;
    if (value === false) hasClosed = true;
  }
  if (!hasOpen || !hasClosed) return hasOpen;

  // Writes move keys to the end, so a recent close can override an older open on a rejoining run.
  const members = new Set(keys);
  let latest = false;
  for (const [key, value] of state) {
    if (members.has(key)) latest = value;
  }
  return latest;
};

const usePersistedShelfOpen = (keys: readonly string[]): [boolean, (next: boolean) => void] => {
  const state = useContext(ManualExpansionStateContext);
  const [open, setOpenState] = useState(() => readLatestShelfOpen(state, keys));
  const keySignature = keys.join('\0');
  const [previousKeySignature, setPreviousKeySignature] = useState(keySignature);
  if (keySignature !== previousKeySignature) {
    setPreviousKeySignature(keySignature);
    if (state) {
      const next = readLatestShelfOpen(state, keys);
      if (next !== open) setOpenState(next);
    }
  }

  useEffect(() => {
    if (!open || !state) return;
    for (const key of keys) {
      if (state.get(key) !== true) rememberManualExpansionState(state, key, true);
    }
  }, [keys, open, state]);

  const setOpen = (next: boolean) => {
    if (state) {
      for (const key of keys) rememberManualExpansionState(state, key, next);
    }
    setOpenState(next);
  };
  return [open, setOpen];
};

export function WorkflowRunShelf({
  group,
  roomId,
  threadId,
  readOnly,
  senderName,
  renderMember,
}: {
  group: WorkflowRunShelfGroup;
  roomId: string;
  threadId?: string;
  readOnly?: boolean;
  senderName?: string;
  renderMember?: (
    member: WorkflowRunShelfGroup['members'][number],
    receipt: ReactNode,
    visible: boolean
  ) => ReactNode;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const { members, summary } = group;
  const disclosureKeys = useMemo(
    () => members.map(({ eventId }) => `${DISCLOSURE_KEY_PREFIX}workflow-shelf:${eventId}`),
    [members]
  );
  const [open, setOpen] = usePersistedShelfOpen(disclosureKeys);
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  const panelId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const armReveal = useRevealOnOpen(open, toggleRef, panelRef);
  return (
    <section className={css.Shelf} data-workflow-run-shelf="" data-message-disclosure="">
      <button
        ref={toggleRef}
        className={css.ShelfToggle}
        type="button"
        data-message-id={open ? undefined : members[0].eventId}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          if (!open) armReveal();
          setOpen(!open);
        }}
      >
        <span className={css.HeaderText}>
          <span className={css.ShelfTop}>
            <span className={css.DotRow} aria-hidden="true">
              {members.slice(0, DOT_LIMIT).map(({ eventId, status }) => (
                <span key={eventId} className={css.FinishedDot[status]} />
              ))}
              {members.length > DOT_LIMIT && (
                <span className={css.MoreDots}>+{members.length - DOT_LIMIT}</span>
              )}
            </span>
            <span className={css.ShelfCount}>
              {t('mindroomUi.workflowRun.shelf.count', { count: members.length })}
            </span>
            {senderName && (
              <span className={css.ShelfSender}>
                <span className={css.Muted} aria-hidden="true">
                  ·
                </span>
                <span className={css.ShelfText} title={senderName} {...ownDirectionBlock}>
                  {senderName}
                </span>
              </span>
            )}
          </span>
          <span className={css.ShelfText} {...ownDirectionLine}>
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
        {/* Start lazy. Once opened, keep receipt controls alive without running hidden effects. */}
        {(open || opened) && (
          <Activity mode={open ? 'visible' : 'hidden'}>
            {members.map((member) => {
              const { eventId, record } = member;
              const receipt = (
                <WorkflowRunCard
                  eventId={eventId}
                  card={record.card}
                  roomId={roomId}
                  threadId={threadId ?? record.threadId}
                  sender={record.sender}
                  updatedAt={record.receivedAt}
                  readOnly={readOnly}
                  nested
                />
              );
              return (
                <div key={eventId} className={css.ShelfItem}>
                  {renderMember ? renderMember(member, receipt, open) : receipt}
                </div>
              );
            })}
          </Activity>
        )}
      </div>
    </section>
  );
}
