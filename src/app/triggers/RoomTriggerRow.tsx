import {
  Fragment,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Icon, Icons, Text } from 'folds';
import { useRelativeTime } from '../i18n/useRelativeTime';
import { copyToClipboard } from '../lib/dom';
import { useAlive } from '../lib/hooks/useAlive';
import { formatNumber } from '../lib/localDigits';
import { revealDirectionControls } from '../ui/directional';
import { IconButton } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { CopyIcon } from '../rich-text/code/CodeBlockIcons';
import { renderPromptText } from '../rich-text/promptText';
import { ConfirmBar } from '../schedules/ConfirmBar';
import { RowSubtitle } from '../schedules/RowSubtitle';
import * as s from '../schedules/roomSchedules.css';
import type { RoomTrigger } from './roomTriggersApi';
import * as css from './roomTriggers.css';

const KIND_KEYS = {
  webhook: 'roomTriggers.kind.webhook',
  room_message: 'roomTriggers.kind.room_message',
  external_event: 'roomTriggers.kind.external_event',
  thread_tag: 'roomTriggers.kind.thread_tag',
  github_pr: 'roomTriggers.kind.github_pr',
  script_check: 'roomTriggers.kind.script_check',
} as const;

const DEST_KEYS = {
  room: 'roomTriggers.destinationRoom',
  thread: 'roomTriggers.destinationThread',
  new_thread: 'roomTriggers.destinationNewThread',
  origin: 'roomTriggers.destinationOrigin',
} as const;

const DISABLED_KEYS = {
  expired: 'roomTriggers.disabledExpired',
  once_consumed: 'roomTriggers.disabledOnceConsumed',
  pr_closed: 'roomTriggers.disabledPrClosed',
  manual: 'roomTriggers.disabledManual',
} as const;

const labelKey = <K extends string>(keys: Record<string, K>, value: string | null) =>
  value !== null && Object.hasOwn(keys, value) ? keys[value] : undefined;
export const triggerKindKey = (kind: string) =>
  labelKey(KIND_KEYS, kind) ?? 'roomTriggers.kind.unknown';

const timeEl = (ts: number, text: string) => (
  <time dateTime={new Date(ts).toISOString()}>{text}</time>
);
const isolated = (text: string) => <bdi>{revealDirectionControls(text)}</bdi>;
const SHORT_UNIT_LOCALES = new Set(['ja', 'tr']);
function formatInterval(seconds: number, locale: string) {
  const [step, unit] = (
    [
      [86400, 'day'],
      [3600, 'hour'],
      [60, 'minute'],
    ] as const
  ).find(([divisor]) => seconds % divisor === 0) ?? [1, 'second'];
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit,
    unitDisplay: SHORT_UNIT_LOCALES.has(locale.split('-')[0] ?? locale) ? 'short' : 'narrow',
    maximumSignificantDigits: 4,
  }).format(seconds / step);
}

export const isExpiredOff = ({ enabled, disabledReason, expiresAt }: RoomTrigger, now: number) =>
  !enabled && (disabledReason === 'expired' || (expiresAt !== null && expiresAt <= now));

export type TriggerMutationKind = 'toggle' | 'delete';
export type TriggerMutation =
  | { kind: TriggerMutationKind; phase: 'pending' }
  | { kind: 'delete'; phase: 'error' }
  | { kind: 'toggle'; phase: 'error'; fromEnabled: boolean };

type Props = {
  trigger: RoomTrigger;
  highlighted: boolean;
  open: boolean;
  grouped: boolean;
  showOffBadge: boolean;
  showOnBadge: boolean;
  now: number;
  formatter: Intl.DateTimeFormat;
  renderOwner: (userId: string) => ReactNode;
  onExpand: () => void;
  onOpenThread?: () => void;
  mutation?: TriggerMutation;
  onMutate: (kind: TriggerMutationKind) => Promise<boolean>;
  onDismissDeleteError: () => void;
};

export function RoomTriggerRow(props: Props) {
  const { trigger, highlighted, open, grouped, showOffBadge, showOnBadge, onExpand } = props;
  const { t } = useTranslation();
  const id = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const desc = trigger.description.trim();
  const kindLabel = t(triggerKindKey(trigger.kind));
  const disabledKey = trigger.enabled ? undefined : labelKey(DISABLED_KEYS, trigger.disabledReason);
  const disabledLabel = disabledKey ? t(disabledKey) : undefined;
  const relativeLastFired = useRelativeTime(
    disabledLabel ? undefined : (trigger.lastFiredAt ?? undefined)
  );
  const lastFired =
    trigger.lastFiredAt === null
      ? t('roomTriggers.neverFired')
      : timeEl(trigger.lastFiredAt, t('roomTriggers.lastFired', { time: relativeLastFired }));
  const errors = trigger.scriptCheck?.consecutiveErrors ?? 0;
  const paused = trigger.enabled && trigger.pausedReason;
  const errorLabel =
    trigger.enabled && errors > 0 ? t('roomTriggers.errorCount', { count: errors }) : undefined;
  const warning = paused ? t('roomTriggers.statePaused') : errorLabel;

  return (
    <article
      className={classNames(s.Item, css.TriggerCard)}
      data-trigger-id={trigger.triggerId}
      data-highlighted={highlighted ? 'true' : undefined}
      data-expanded={open ? 'true' : undefined}
    >
      <div role="heading" aria-level={grouped ? 4 : 3} className={s.RowHeading}>
        <button
          ref={toggleRef}
          type="button"
          data-trigger-toggle=""
          className={s.RowHeader}
          aria-expanded={open}
          aria-controls={open ? `${id}-drawer` : undefined}
          onClick={() => {
            toggleRef.current?.focus();
            onExpand();
          }}
        >
          <span className={s.RowBody}>
            <span className={s.RowTopLine}>
              <Text
                as="span"
                id={`${id}-title`}
                size="H5"
                dir="auto"
                className={classNames(s.RowTitle, s.Wrap, !open && css.TitleClamped)}
              >
                {desc ? revealDirectionControls(desc) : isolated(trigger.triggerId)}
              </Text>
              {warning && <span className={s.StatusPill.warning}>{warning}</span>}
              {trigger.enabled && showOnBadge && (
                <span className={s.StatusPill.success}>{t('roomTriggers.stateOn')}</span>
              )}
              {showOffBadge && !trigger.enabled && (
                <span className={s.StatusPill.neutral}>{t('roomTriggers.stateOff')}</span>
              )}
            </span>
            <span className={css.Subtitle}>
              <RowSubtitle parts={[kindLabel, disabledLabel ?? lastFired]} />
            </span>
          </span>
          <span className={classNames(s.Chevron, open && s.ChevronOpen)} aria-hidden="true">
            <Icon size="100" src={Icons.ChevronBottom} />
          </span>
        </button>
      </div>
      {open && (
        <TriggerDrawer
          row={props}
          {...{ id, kindLabel, disabledLabel, errorLabel }}
          onFocusDisclosure={() => toggleRef.current?.focus()}
        />
      )}
    </article>
  );
}

type DetailsContext = { id: string; kindLabel: string; disabledLabel?: string };
type DrawerProps = DetailsContext & {
  row: Props;
  errorLabel?: string;
  onFocusDisclosure: () => void;
};

function TriggerDrawer({
  row,
  id,
  kindLabel,
  disabledLabel,
  errorLabel,
  onFocusDisclosure,
}: DrawerProps) {
  const { trigger, onOpenThread, mutation, onMutate, onDismissDeleteError, now } = row;
  const { t } = useTranslation();
  const busy = mutation?.phase === 'pending' ? mutation.kind : undefined;
  const error = mutation?.phase === 'error' ? mutation.kind : undefined;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<{ ok: boolean }>();
  const copied = copyFeedback?.ok === true;
  const deleteBtnRef = useRef<HTMLButtonElement>(null);
  const keepBtnRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const promptToggleRef = useRef<HTMLButtonElement>(null);
  const pendingPromptReveal = useRef(false);
  const isAlive = useAlive();

  const promptText = trigger.prompt?.trim() ? trigger.prompt : undefined;
  const longPrompt =
    promptText !== undefined && (promptText.length > 180 || promptText.split('\n').length > 3);
  const showDeleteBar = trigger.canManage && (confirmDelete || mutation?.kind === 'delete');
  const isBusy = Boolean(busy) || undefined;
  const expiredOff = isExpiredOff(trigger, now);
  const script = trigger.scriptCheck;

  useEffect(() => setPromptExpanded(false), [promptText]);
  useLayoutEffect(() => {
    if (!promptExpanded && pendingPromptReveal.current) {
      pendingPromptReveal.current = false;
      promptToggleRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [promptExpanded]);
  useEffect(() => {
    if (confirmDelete) keepBtnRef.current?.focus();
  }, [confirmDelete]);

  useEffect(() => {
    if (!copyFeedback?.ok) return undefined;
    const timer = window.setTimeout(() => setCopyFeedback(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [copyFeedback]);

  const copyId = async (button: HTMLButtonElement) => {
    const ok = await copyToClipboard(trigger.triggerId, button);
    if (!isAlive()) return;
    // A new result also restarts the success timer after a repeated copy.
    setCopyFeedback({ ok });
    if (!ok) setDetailsOpen(true);
  };
  const deleteTrigger = async () => {
    if (!(await onMutate('delete')) || !isAlive()) return;
    if (confirmRef.current?.contains(document.activeElement)) onFocusDisclosure();
    setConfirmDelete(false);
  };
  const closeConfirm = () => {
    if (busy) return;
    setConfirmDelete(false);
    onDismissDeleteError();
    deleteBtnRef.current?.focus();
  };
  const titleId = `${id}-title`;
  const toggleKey =
    busy === 'toggle'
      ? 'roomTriggers.updating'
      : trigger.enabled
        ? 'roomTriggers.disable'
        : 'roomTriggers.enable';

  return (
    <div id={`${id}-drawer`} className={s.Drawer}>
      {trigger.enabled && trigger.pausedReason && (
        <Text size="T200" className={classNames(s.NoticeBar, s.Wrap)}>
          {t('roomTriggers.pausedNotice', {
            reason: revealDirectionControls(trigger.pausedReason),
          })}
        </Text>
      )}
      {errorLabel && (
        <Text size="T200" className={classNames(s.NoticeBar, s.Wrap)}>
          {errorLabel}
          {script?.lastErrorCode && <> · {isolated(script.lastErrorCode)}</>}
          {script?.lastErrorMessage && <> · {isolated(script.lastErrorMessage)}</>}
        </Text>
      )}
      {promptText && (
        <div className={s.PromptWell} role="region" aria-label={t('roomTriggers.prompt')}>
          <Text
            id={`${id}-prompt`}
            as="p"
            size="T300"
            dir="auto"
            className={classNames(s.Prompt, longPrompt && !promptExpanded && s.PromptClamped)}
          >
            {renderPromptText(promptText)}
          </Text>
          {longPrompt && (
            <button
              ref={promptToggleRef}
              type="button"
              className={s.PromptToggle}
              aria-controls={`${id}-prompt`}
              aria-expanded={promptExpanded}
              onClick={() => {
                pendingPromptReveal.current = promptExpanded;
                setPromptExpanded(!promptExpanded);
              }}
            >
              {t(promptExpanded ? 'roomSchedules.showLessPrompt' : 'roomSchedules.showFullPrompt')}
            </button>
          )}
        </div>
      )}
      <div className={s.ActionsRow}>
        <div className={s.ActionsPrimary}>
          {onOpenThread && (
            <KitButton
              size="sm"
              before={<Icon size="100" src={Icons.Thread} aria-hidden />}
              onClick={onOpenThread}
            >
              {t('roomTriggers.openThread')}
            </KitButton>
          )}
          <KitButton
            size="sm"
            fill="None"
            aria-expanded={detailsOpen}
            aria-controls={detailsOpen ? `${id}-details` : undefined}
            onClick={() => setDetailsOpen(!detailsOpen)}
          >
            {t(detailsOpen ? 'roomSchedules.hideDetails' : 'roomSchedules.details')}
          </KitButton>
        </div>
        <div className={s.ActionsSecondary}>
          <KitButton
            size="sm"
            fill="None"
            before={copied ? <Icon size="100" src={Icons.Check} aria-hidden /> : <CopyIcon />}
            onClick={(event) => void copyId(event.currentTarget)}
          >
            {t('roomSchedules.copyId')}
          </KitButton>
          <span className={copied ? s.CopiedStatus : s.SrOnly} role="status">
            {copied ? t('roomSchedules.copied') : ''}
          </span>
          {trigger.canManage && (
            <>
              {!expiredOff && (
                <KitButton
                  size="sm"
                  aria-describedby={titleId}
                  aria-disabled={isBusy}
                  onClick={() => void onMutate('toggle')}
                >
                  {t(toggleKey)}
                </KitButton>
              )}
              <IconButton
                ref={deleteBtnRef}
                type="button"
                size="300"
                radii="300"
                variant="Critical"
                className={s.IconAction}
                aria-label={t('roomTriggers.delete')}
                aria-describedby={titleId}
                aria-expanded={showDeleteBar}
                aria-controls={showDeleteBar ? `${id}-confirm` : undefined}
                aria-disabled={isBusy}
                onClick={() => {
                  if (showDeleteBar) closeConfirm();
                  else if (!busy) setConfirmDelete(true);
                }}
              >
                <Icon size="100" src={Icons.Delete} />
              </IconButton>
            </>
          )}
        </div>
      </div>
      {expiredOff && trigger.canManage && (
        <Text size="T200" priority="300">
          {t('roomTriggers.expiredCannotEnable')}
        </Text>
      )}
      {error === 'toggle' && (
        <Text size="T200" role="alert" className={s.CancelError}>
          {t('roomTriggers.toggleError')}
        </Text>
      )}
      {copyFeedback?.ok === false && (
        <Text size="T200" role="status" className={s.NoticeBar}>
          {t('roomTriggers.copyFailed')}
        </Text>
      )}
      {showDeleteBar && (
        <ConfirmBar
          ref={confirmRef}
          id={`${id}-confirm`}
          keepRef={keepBtnRef}
          prompt={t('roomTriggers.deleteConfirm')}
          error={error === 'delete' ? t('roomTriggers.deleteError') : undefined}
          keepLabel={t('roomTriggers.keep')}
          confirmLabel={t(
            busy === 'delete' ? 'roomTriggers.deleting' : 'roomTriggers.deleteTrigger'
          )}
          busy={Boolean(busy)}
          onKeep={closeConfirm}
          onConfirm={() => void deleteTrigger()}
        />
      )}
      {detailsOpen && <TriggerDetails row={row} {...{ id, kindLabel, disabledLabel }} />}
    </div>
  );
}

function TriggerDetails({ row, id, kindLabel, disabledLabel }: DetailsContext & { row: Props }) {
  const { trigger, formatter, renderOwner } = row;
  const { t } = useTranslation();
  const { agent, scriptCheck: script, sourceId, ownerUserId, lastFiredAt, expiresAt } = trigger;
  const destKey = labelKey(DEST_KEYS, trigger.threadMode);
  const status = t(trigger.enabled ? 'roomTriggers.stateOn' : 'roomTriggers.stateOff');
  const primaryAgent = agent ?? script?.executingAgent;
  const options = [
    trigger.once && t('roomTriggers.optionOnce'),
    trigger.silent && t('roomSchedules.silent'),
    trigger.draftOnly && t('roomTriggers.optionDraftOnly'),
    trigger.reopenOnFire && t('roomTriggers.optionReopen'),
  ]
    .filter(Boolean)
    .join(' · ');
  const formatTime = (ts: number) => timeEl(ts, formatter.format(ts));
  const locale = formatter.resolvedOptions().locale;
  const triggerId = <code className={s.TaskId}>{isolated(trigger.triggerId)}</code>;
  const kind = (
    <>
      {kindLabel}
      {sourceId && <> · {isolated(sourceId)}</>}
    </>
  );
  const entries = [
    ['roomTriggers.triggerId', triggerId],
    ['roomTriggers.status', disabledLabel ? `${status} (${disabledLabel})` : status],
    ['roomTriggers.kindLabel', kind],
    ['roomTriggers.relation', trigger.relation === 'watch' && t('roomTriggers.watchingRoom')],
    ['roomSchedules.destination', destKey && t(destKey)],
    ['roomTriggers.agent', primaryAgent && isolated(primaryAgent)],
    [
      'roomTriggers.executingAgent',
      agent && script && agent !== script.executingAgent && isolated(script.executingAgent),
    ],
    ['roomTriggers.options', options],
    ['roomTriggers.owner', ownerUserId && <bdi>{renderOwner(ownerUserId)}</bdi>],
    [
      'roomTriggers.lastFiredLabel',
      lastFiredAt === null ? t('roomTriggers.neverFired') : formatTime(lastFiredAt),
    ],
    ['roomTriggers.expires', expiresAt !== null && formatTime(expiresAt)],
    ['roomTriggers.checkInterval', script && formatInterval(script.pollIntervalSeconds, locale)],
    ['roomTriggers.lastChecked', script?.lastRunAt != null && formatTime(script.lastRunAt)],
    [
      'roomTriggers.consecutiveErrors',
      script?.consecutiveErrors != null && formatNumber(script.consecutiveErrors, locale),
    ],
    [
      'roomTriggers.autoWakes',
      script?.autoWakeCount != null && formatNumber(script.autoWakeCount, locale),
    ],
  ] as const;
  return (
    <dl id={`${id}-details`} className={s.Metadata}>
      {entries.map(
        ([label, value]) =>
          value && (
            <Fragment key={label}>
              <Text as="dt" size="T200" className={s.MetaLabel}>
                {t(label)}
              </Text>
              <Text as="dd" size="T200" className={s.Wrap}>
                {value}
              </Text>
            </Fragment>
          )
      )}
    </dl>
  );
}
