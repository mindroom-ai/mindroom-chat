import { IconButton } from '../ui/glass/GlassPrimitives';
import {
  Fragment,
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Text } from 'folds';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { copyToClipboard } from '../lib/dom';
import { RoomDialogEmpty, RoomDialogFrame } from '../ui/RoomDialogOverlay';
import { KitButton } from '../ui/kit/Button';
import { CopyIcon } from '../rich-text/code/CodeBlockIcons';
import { useOwnerMention } from '../messages/useOwnerMention';
import {
  parseScheduleTimestamp,
  type ParsedScheduledTask,
} from '../matrix/protocol/scheduledTaskContract';
import * as sched from './roomSchedules';
import { ConfirmBar } from './ConfirmBar';
import { CountedFilterStrip } from './CountedFilterStrip';
import { PromptPreview } from './PromptPreview';
import { RowSubtitle } from './RowSubtitle';
import { useScheduleCancelState } from './useScheduleCancelState';
import * as css from './roomSchedules.css';

type ScheduleFilter = 'all' | 'once' | 'recurring';

const COPY_FEEDBACK_MS = 2_000;
const IMMINENT_COUNTDOWN_WINDOW_MS = 120_000;
const COMPACT_BTN = { size: 'sm', className: css.CompactAction } as const;

const filterByType = (tasks: readonly ParsedScheduledTask[], filter: ScheduleFilter) =>
  filter === 'all'
    ? tasks
    : tasks.filter((task) => sched.isRecurringTask(task) === (filter === 'recurring'));
const timeEl = (ts: number, label: string) => (
  <time dateTime={new Date(ts).toISOString()}>{label}</time>
);

const MetaRow = ({
  label,
  children,
  wrap,
}: {
  label: string;
  children: ReactNode;
  wrap?: boolean;
}) => (
  <>
    <Text as="dt" size="T200" className={css.MetaLabel}>
      {label}
    </Text>
    <Text as="dd" size="T200" className={wrap ? css.Wrap : undefined}>
      {children}
    </Text>
  </>
);

type ScheduleContext = {
  now: number;
  locale: string;
  formatter: Intl.DateTimeFormat;
  grouped: boolean;
  canManageCancel: boolean;
  cancel: ReturnType<typeof useScheduleCancelState>;
  renderOwner: (userId: string) => ReactNode;
  onOpenThread: (threadId: string) => void;
};

function ScheduleAccordionItem({
  ctx,
  task,
  open,
  onToggle,
}: {
  ctx: ScheduleContext;
  task: ParsedScheduledTask;
  open: boolean;
  onToggle: () => void;
}) {
  const { now, locale, formatter, grouped, onOpenThread } = ctx;
  const { t } = useTranslation();
  const id = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);

  const toggleButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const keepButtonRef = useRef<HTMLButtonElement>(null);
  const confirmBarRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => setPromptExpanded(false), [task.message]);

  const commandSafe = sched.isCommandSafeTaskId(task.taskId);
  const canCancel = Boolean(
    ctx.canManageCancel &&
    commandSafe &&
    (task.newThread || !task.threadId || isConfirmedMatrixEventId(task.threadId))
  );
  const cancelStatus = ctx.cancel.statusByTaskId.get(task.taskId);
  const isCancelling = cancelStatus === 'pending';
  const cancelSent = cancelStatus === 'sent';
  const cancelError = cancelStatus === 'error';
  const showCancelBar = Boolean(canCancel && (confirmingCancel || isCancelling || cancelError));

  useEffect(() => {
    if (!open || !canCancel) setConfirmingCancel(false);
    if (!open) setCopyFailed(false);
  }, [canCancel, open]);
  useEffect(() => {
    if (confirmingCancel) keepButtonRef.current?.focus();
  }, [confirmingCancel]);

  const recurring = sched.isRecurringTask(task);
  const executionTime = sched.getScheduleTimestamp(task);
  const createdTime = parseScheduleTimestamp(task.createdAt);
  const updatedTime = parseScheduleTimestamp(task.updatedAt);
  const awaiting = !recurring && executionTime !== undefined && executionTime <= now;
  const tone = awaiting ? 'warning' : recurring ? 'success' : 'primary';

  const cronLabel = task.cronExpression ? (
    <bdi>
      {task.cronExpression} ({task.cronTimezone ?? 'UTC'})
    </bdi>
  ) : undefined;
  const destinationLabel = t(
    task.newThread
      ? 'roomSchedules.newThread'
      : task.threadId
        ? 'roomSchedules.thread'
        : 'roomSchedules.roomTimeline'
  );
  const historyChip =
    task.historyLimit === 0
      ? t('roomSchedules.noHistory')
      : typeof task.historyLimit === 'number' && task.historyLimit > 0
        ? t('roomSchedules.recentMessages', { total: task.historyLimit })
        : undefined;
  const statusLabel = awaiting
    ? t('roomSchedules.awaitingShort')
    : recurring
      ? sched.formatShortCadence(task, t)
      : executionTime !== undefined
        ? sched.formatRelativeCountdown(executionTime, now, t, locale)
        : undefined;

  const formatTime = (ts: number) => timeEl(ts, formatter.format(ts));
  const timingNode = recurring ? (
    task.cronDescription ? (
      <span dir="auto">{task.cronDescription}</span>
    ) : (
      (cronLabel ?? t('roomSchedules.unknownTime'))
    )
  ) : executionTime === undefined ? (
    t('roomSchedules.unknownTime')
  ) : (
    timeEl(executionTime, sched.formatCompactExecutionTime(executionTime, now, locale))
  );
  const badges = [
    task.silent && t('roomSchedules.silent'),
    task.isConditional && t('roomSchedules.conditional'),
    task.model && <bdi>{task.model}</bdi>,
  ].filter(Boolean);
  const subtitleParts = [
    timingNode,
    awaiting && <span className={css.Awaiting}>{t('roomSchedules.awaitingExecution')}</span>,
    destinationLabel,
    ...(open ? [] : badges),
  ].filter(Boolean);
  const chips = [
    t(recurring ? 'roomSchedules.recurring' : 'roomSchedules.once'),
    ...badges,
    historyChip,
  ].filter(Boolean);

  const handleCopyId = async (trigger: HTMLButtonElement) => {
    const ok = await copyToClipboard(task.taskId, trigger);
    if (!mountedRef.current) return;
    if (ok) {
      setCopyFailed(false);
      setCopied(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(
        () => mountedRef.current && setCopied(false),
        COPY_FEEDBACK_MS
      );
    } else {
      setCopied(false);
      setCopyFailed(true);
      setDetailsOpen(true);
    }
  };

  const handleKeepCancel = () => {
    if (isCancelling) return;
    setConfirmingCancel(false);
    ctx.cancel.clearCancelError(task.taskId);
    cancelButtonRef.current?.focus();
  };

  const handleConfirmCancelClick = async () => {
    if (isCancelling) return;
    if ((await ctx.cancel.handleCancelTask(task)) && mountedRef.current) {
      const shouldRestoreFocus = Boolean(confirmBarRef.current?.contains(document.activeElement));
      setConfirmingCancel(false);
      if (shouldRestoreFocus) toggleButtonRef.current?.focus();
    }
  };

  return (
    <article
      className={css.Item}
      data-expanded={open ? 'true' : undefined}
      data-schedule-task-id={task.taskId}
    >
      <div role="heading" aria-level={grouped ? 4 : 3} className={css.RowHeading}>
        {/* eslint-disable-next-line mindroom/no-raw-button -- The schedule row header ties its icon, title and status to a tracked disclosure. */}
        <button
          ref={toggleButtonRef}
          type="button"
          data-schedule-toggle=""
          data-schedule-task-id={task.taskId}
          className={css.RowHeader}
          aria-expanded={open}
          aria-controls={open ? `${id}-drawer` : undefined}
          onClick={() => {
            toggleButtonRef.current?.focus();
            onToggle();
          }}
        >
          <span className={css.IconTile[tone]} aria-hidden="true">
            <Icon
              size="100"
              src={awaiting ? Icons.Warning : recurring ? Icons.Reload : Icons.Clock}
            />
          </span>
          <span className={css.RowBody}>
            <span className={css.RowTopLine}>
              <Text as="span" size="H5" className={classNames(css.RowTitle, css.Wrap)} dir="auto">
                {task.description ?? task.taskId}
              </Text>
              {statusLabel && <span className={css.StatusPill[tone]}>{statusLabel}</span>}
            </span>
            <RowSubtitle parts={subtitleParts} />
          </span>
          <span className={classNames(css.Chevron, open && css.ChevronOpen)} aria-hidden="true">
            <Icon size="100" src={Icons.ChevronBottom} />
          </span>
        </button>
      </div>

      {open && (
        <div id={`${id}-drawer`} className={css.Drawer}>
          <div className={css.ChipRow}>
            {chips.map((chip, i) => (
              <span key={i} className={css.Chip}>
                {chip}
              </span>
            ))}
          </div>

          <PromptPreview
            id={id}
            label={t('roomSchedules.prompt')}
            prompt={task.message}
            unavailable={t('roomSchedules.promptUnavailable')}
            expanded={promptExpanded}
            onExpandedChange={setPromptExpanded}
          />

          <div className={css.ActionsRow}>
            <div className={css.ActionsPrimary}>
              {!task.newThread && task.threadId && (
                <KitButton
                  {...COMPACT_BTN}
                  before={<Icon size="100" src={Icons.Thread} aria-hidden />}
                  onClick={() => onOpenThread(task.threadId!)}
                >
                  {t('roomSchedules.openThread')}
                </KitButton>
              )}
              <KitButton
                {...COMPACT_BTN}
                fill="None"
                aria-expanded={detailsOpen}
                aria-controls={detailsOpen ? `${id}-details` : undefined}
                onClick={() => setDetailsOpen((v) => !v)}
              >
                {t(detailsOpen ? 'roomSchedules.hideDetails' : 'roomSchedules.details')}
              </KitButton>
            </div>

            <div className={css.ActionsSecondary}>
              <KitButton
                {...COMPACT_BTN}
                fill="None"
                before={copied ? <Icon size="100" src={Icons.Check} aria-hidden /> : <CopyIcon />}
                onClick={(event) => void handleCopyId(event.currentTarget)}
              >
                {t('roomSchedules.copyId')}
              </KitButton>
              <span
                className={copied ? css.CopiedStatus : css.SrOnly}
                role="status"
                aria-live="polite"
              >
                {copied ? t('roomSchedules.copied') : ''}
              </span>

              {canCancel && (
                <IconButton
                  ref={cancelButtonRef}
                  size="300"
                  radii="300"
                  fill="None"
                  className={css.IconAction}
                  variant="Critical"
                  aria-label={t('roomSchedules.cancel')}
                  title={t('roomSchedules.cancel')}
                  aria-expanded={showCancelBar}
                  aria-controls={showCancelBar ? `${id}-confirm` : undefined}
                  aria-disabled={isCancelling || cancelSent || undefined}
                  onClick={() => {
                    if (isCancelling || cancelSent) return;
                    if (showCancelBar) handleKeepCancel();
                    else setConfirmingCancel(true);
                  }}
                >
                  <Icon
                    size="100"
                    src={Icons.Delete}
                    className={isCancelling || cancelSent ? css.IconMuted : undefined}
                  />
                </IconButton>
              )}
            </div>
          </div>

          {showCancelBar && (
            <ConfirmBar
              ref={confirmBarRef}
              keepRef={keepButtonRef}
              id={`${id}-confirm`}
              prompt={t('roomSchedules.cancelConfirm')}
              error={cancelError ? t('roomSchedules.cancelError') : undefined}
              keepLabel={t('roomSchedules.keep')}
              confirmLabel={t(
                isCancelling ? 'roomSchedules.cancelling' : 'roomSchedules.cancelTask'
              )}
              busy={isCancelling}
              onKeep={handleKeepCancel}
              onConfirm={() => void handleConfirmCancelClick()}
            />
          )}

          <div
            role="status"
            aria-live="polite"
            data-schedule-cancel-status=""
            className={cancelSent ? css.CancelSentBar : css.SrOnly}
          >
            {cancelSent && <Text size="T200">{t('roomSchedules.cancellationSent')}</Text>}
          </div>
          <div
            role="status"
            aria-live="polite"
            data-schedule-action-status=""
            className={copyFailed ? css.NoticeBar : css.SrOnly}
          >
            {copyFailed && <Text size="T200">{t('roomSchedules.copyFailed')}</Text>}
          </div>

          {detailsOpen && (
            <dl id={`${id}-details`} className={css.Metadata}>
              <MetaRow label={t('roomSchedules.taskId')} wrap>
                <code className={css.TaskId}>
                  <bdi>{task.taskId}</bdi>
                </code>
              </MetaRow>
              {task.createdBy && (
                <MetaRow label={t('roomSchedules.owner')} wrap>
                  <bdi>{ctx.renderOwner(task.createdBy)}</bdi>
                </MetaRow>
              )}
              <MetaRow label={t('roomSchedules.model')} wrap>
                {task.model ? <bdi>{task.model}</bdi> : t('roomSchedules.inheritedModel')}
              </MetaRow>
              {(task.historyLimit === null || historyChip) && (
                <MetaRow label={t('roomSchedules.historyLimit')}>
                  {task.historyLimit === null ? t('roomSchedules.fullHistory') : historyChip}
                </MetaRow>
              )}
              <MetaRow
                label={t(recurring ? 'roomSchedules.recurrence' : 'roomSchedules.executionTime')}
                wrap
              >
                {recurring ? (
                  task.cronDescription ? (
                    <Box direction="Column" gap="100">
                      <span dir="auto">{task.cronDescription}</span>
                      {cronLabel && (
                        <Text as="span" size="T200" className={classNames(css.MetaLabel, css.Wrap)}>
                          {cronLabel}
                        </Text>
                      )}
                    </Box>
                  ) : (
                    (cronLabel ?? t('roomSchedules.unknownTime'))
                  )
                ) : executionTime === undefined ? (
                  t('roomSchedules.unknownTime')
                ) : (
                  formatTime(executionTime)
                )}
              </MetaRow>
              {createdTime !== undefined && (
                <MetaRow label={t('roomSchedules.createdAt')}>{formatTime(createdTime)}</MetaRow>
              )}
              {updatedTime !== undefined && updatedTime !== createdTime && (
                <MetaRow label={t('roomSchedules.updatedAt')}>{formatTime(updatedTime)}</MetaRow>
              )}
              <MetaRow label={t('roomSchedules.destination')}>{destinationLabel}</MetaRow>
            </dl>
          )}
        </div>
      )}
    </article>
  );
}

type RoomSchedulesDialogProps = {
  roomId: string;
  tasks: readonly ParsedScheduledTask[];
  openThreadId?: string;
  onClose: () => void;
  onOpenThread: (threadId: string) => void;
  onCancelTask?: (task: ParsedScheduledTask) => Promise<void>;
  ref?: Ref<HTMLDivElement>;
};

export function RoomSchedulesDialog({
  roomId,
  tasks,
  openThreadId,
  onClose,
  onOpenThread,
  onCancelTask,
  ref,
}: RoomSchedulesDialogProps) {
  const { t, i18n } = useTranslation();
  const renderOwner = useOwnerMention(roomId);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [now, setNow] = useState(Date.now);
  const [filter, setFilter] = useState<ScheduleFilter>('all');
  const inThread = (task: ParsedScheduledTask) =>
    openThreadId !== undefined && sched.isScheduleInThread(task, openThreadId);
  const [expandedId, setExpandedId] = useState<string | null>(() => {
    const candidates = tasks.length === 1 ? tasks : tasks.filter(inThread);
    return candidates.length === 1 ? candidates[0]!.taskId : null;
  });
  const cancel = useScheduleCancelState(roomId, onCancelTask);

  const locale = i18n.resolvedLanguage ?? i18n.language;
  const formatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'long' }),
    [locale]
  );

  const recurringCount = tasks.filter(sched.isRecurringTask).length;
  const onceCount = tasks.length - recurringCount;
  const showFilterBar = onceCount > 0 && recurringCount > 0;
  const effectiveFilter: ScheduleFilter =
    (filter === 'once' && onceCount === 0) || (filter === 'recurring' && recurringCount === 0)
      ? 'all'
      : filter;
  const filteredTasks = useMemo(
    () => filterByType(tasks, effectiveFilter),
    [effectiveFilter, tasks]
  );

  useEffect(() => {
    if (expandedId !== null && !tasks.some((task) => task.taskId === expandedId)) {
      setExpandedId(null);
    }
    if (!showFilterBar && filter !== 'all') setFilter('all');
  }, [expandedId, filter, showFilterBar, tasks]);

  const hasCancel = Boolean(onCancelTask);

  // Recover focus inside the dialog if a focused task row, filter button, or action control unmounted.
  useLayoutEffect(() => {
    const modal = dialogRef.current;
    if (!modal) return;
    const active = modal.ownerDocument.activeElement;
    if (active && active !== modal.ownerDocument.body) return;
    const fallback =
      modal.querySelector<HTMLButtonElement>(
        '[data-expanded="true"] button[data-schedule-toggle]'
      ) ?? modal.querySelector<HTMLButtonElement>('button[data-schedule-toggle]');
    (fallback ?? closeButtonRef.current)?.focus();
  }, [cancel.statusByTaskId, expandedId, filteredTasks, hasCancel, showFilterBar]);

  const threadTasks = filteredTasks.filter(inThread);
  const elsewhereTasks = filteredTasks.filter((task) => !inThread(task));
  const grouped = threadTasks.length > 0 && elsewhereTasks.length > 0;
  const groups = [
    ['thread', 'roomSchedules.thisThread', threadTasks],
    ['elsewhere', 'roomSchedules.elsewhereInRoom', elsewhereTasks],
  ] as const;

  const hasImminentTask = tasks.some((task) => {
    const ts = sched.getScheduleTimestamp(task);
    return (
      !sched.isRecurringTask(task) &&
      ts !== undefined &&
      ts > now &&
      ts - now <= IMMINENT_COUNTDOWN_WINDOW_MS
    );
  });
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), hasImminentTask ? 1_000 : 10_000);
    return () => window.clearInterval(timer);
  }, [hasImminentTask]);

  const handleSelectFilter = (nextFilter: ScheduleFilter) => {
    setFilter(nextFilter);
    const nextFiltered = filterByType(tasks, nextFilter);
    if (nextFiltered.length === 1) setExpandedId(nextFiltered[0]!.taskId);
  };

  const itemCtx: ScheduleContext = {
    now,
    locale,
    formatter,
    grouped,
    canManageCancel: Boolean(onCancelTask),
    cancel,
    renderOwner,
    onOpenThread,
  };

  return (
    <RoomDialogFrame
      ref={ref}
      modalRef={dialogRef}
      closeButtonRef={closeButtonRef}
      icon={Icons.Clock}
      title={t('roomSchedules.title')}
      count={tasks.length}
      closeLabel={t('roomSchedules.close')}
      onClose={onClose}
    >
      {tasks.length === 0 ? (
        <RoomDialogEmpty title={t('roomSchedules.empty')} hint={t('roomSchedules.emptyHint')} />
      ) : (
        <>
          {showFilterBar && (
            <CountedFilterStrip
              label={t('roomSchedules.filterLabel')}
              options={[
                ['all', t('roomSchedules.filterAll'), tasks.length],
                ['once', t('roomSchedules.once'), onceCount],
                ['recurring', t('roomSchedules.recurring'), recurringCount],
              ]}
              value={effectiveFilter}
              onSelect={handleSelectFilter}
            />
          )}

          <Box direction="Column" gap="200">
            {groups.map(([groupId, heading, groupTasks]) => (
              <Fragment key={groupId}>
                {grouped && (
                  <Text as="h3" size="T300" priority="300" className={css.GroupHeading}>
                    {t(heading)}
                  </Text>
                )}
                {groupTasks.map((task) => {
                  const open = expandedId === task.taskId;
                  return (
                    <ScheduleAccordionItem
                      key={task.taskId}
                      ctx={itemCtx}
                      task={task}
                      open={open}
                      onToggle={() => setExpandedId(open ? null : task.taskId)}
                    />
                  );
                })}
              </Fragment>
            ))}
          </Box>
        </>
      )}
    </RoomDialogFrame>
  );
}
