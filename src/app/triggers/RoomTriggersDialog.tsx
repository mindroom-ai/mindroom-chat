import { type Ref, useLayoutEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Text } from 'folds';
import { localDigits } from '../lib/localDigits';
import { RoomDialogEmpty, RoomDialogFrame } from '../ui/RoomDialogOverlay';
import { revealDirectionControls } from '../ui/directional';
import { KitButton } from '../ui/kit/Button';
import { TextField } from '../ui/kit/TextField';
import { useOwnerMention } from '../messages/useOwnerMention';
import * as s from '../schedules/roomSchedules.css';
import {
  RoomTriggerRow,
  triggerKindKey,
  type TriggerMutation,
  type TriggerMutationKind,
} from './RoomTriggerRow';
import { TriggersIcon } from './TriggersIcon';
import type { RoomTrigger } from './roomTriggersApi';

type TriggerFilter = 'active' | 'off' | 'all';
const DISCLOSURE = 'button[data-trigger-toggle]';
const statusOf = (trigger: RoomTrigger): TriggerFilter => (trigger.enabled ? 'active' : 'off');

/** Only wake the dialog when an off trigger's Enable action needs to change. */
function useTriggerClock(triggers: readonly RoomTrigger[], loadFailed: boolean) {
  const [now, setNow] = useState(Date.now);
  useLayoutEffect(() => {
    if (loadFailed) return undefined;
    let next = Infinity;
    for (const { enabled, canManage, disabledReason, expiresAt } of triggers) {
      if (
        !enabled &&
        canManage &&
        disabledReason !== 'expired' &&
        expiresAt !== null &&
        expiresAt > now
      ) {
        next = Math.min(next, expiresAt);
      }
    }
    if (!Number.isFinite(next)) return undefined;
    const delay = next - Date.now();
    if (delay <= 0) {
      setNow(Date.now());
      return undefined;
    }
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, delay));
    return () => window.clearTimeout(timer);
  }, [loadFailed, now, triggers]);
  return now;
}

type RoomTriggersDialogProps = {
  roomId: string;
  triggers: readonly RoomTrigger[];
  openThreadId?: string;
  loading?: boolean;
  loadFailed?: boolean;
  highlightTriggerId?: string;
  onClose: () => void;
  onOpenThread: (threadId: string, targetRoomId?: string) => void;
  onToggleTrigger: (triggerId: string, enabled: boolean) => Promise<void>;
  onDeleteTrigger: (triggerId: string) => Promise<void>;
  ref?: Ref<HTMLDivElement>;
};

export function RoomTriggersDialog({
  roomId,
  triggers,
  openThreadId,
  loading = false,
  loadFailed = false,
  highlightTriggerId,
  onClose,
  onOpenThread,
  onToggleTrigger,
  onDeleteTrigger,
  ref,
}: RoomTriggersDialogProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const formatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'long' }),
    [locale]
  );
  const renderOwner = useOwnerMention(roomId);
  const modalRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const highlightedRef = useRef<HTMLElement>(null);
  const highlightRequest = useRef<{ id?: string; applied: boolean }>({ applied: false });
  const [filter, setFilter] = useState<TriggerFilter>();
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const now = useTriggerClock(triggers, loadFailed);
  const [mutations, setMutations] = useState<ReadonlyMap<string, TriggerMutation>>(() => new Map());
  const activeRequests = useRef<Set<string> | null>(null);

  useLayoutEffect(() => {
    activeRequests.current = new Set();
    return () => {
      activeRequests.current = null;
    };
  }, []);

  const runMutation = async (trigger: RoomTrigger, kind: TriggerMutationKind) => {
    const { triggerId } = trigger;
    const requests = activeRequests.current;
    // Lock synchronously, even before React commits the pending state to the buttons.
    if (!trigger.canManage || !requests || requests.has(triggerId)) return false;
    requests.add(triggerId);
    setMutations((previous) => new Map(previous).set(triggerId, { kind, phase: 'pending' }));
    let ok = false;
    try {
      await (kind === 'toggle'
        ? onToggleTrigger(triggerId, !trigger.enabled)
        : onDeleteTrigger(triggerId));
      ok = true;
    } catch {
      // Keep the failure for the row even if it is currently hidden or collapsed.
    }
    if (activeRequests.current !== requests) return false;
    requests.delete(triggerId);
    setMutations((previous) => {
      const next = new Map(previous);
      if (ok) next.delete(triggerId);
      else next.set(triggerId, { kind, phase: 'error' });
      return next;
    });
    return ok;
  };

  const dismissDeleteError = (triggerId: string) =>
    setMutations((previous) => {
      const state = previous.get(triggerId);
      if (state?.kind !== 'delete' || state.phase !== 'error') return previous;
      const next = new Map(previous);
      next.delete(triggerId);
      return next;
    });

  const activeCount = triggers.filter((trigger) => trigger.enabled).length;
  const offCount = triggers.length - activeCount;
  const canFilter = activeCount > 0 && offCount > 0;
  const defaultFilter = activeCount > 0 ? 'active' : 'off';
  const selected = filter ?? defaultFilter;
  const effectiveFilter = !triggers.length
    ? 'all'
    : (selected === 'active' && !activeCount) || (selected === 'off' && !offCount)
      ? defaultFilter
      : selected;

  const needle = query.trim().toLocaleLowerCase(locale);
  const allMatches = useMemo(
    () =>
      needle
        ? triggers.filter((row) =>
            [
              row.description,
              row.triggerId,
              t(triggerKindKey(row.kind)),
              row.agent,
              row.scriptCheck?.executingAgent,
              row.ownerUserId,
              row.sourceId,
              row.prompt,
            ].some((value) => value?.toLocaleLowerCase(locale).includes(needle))
          )
        : triggers,
    [locale, needle, t, triggers]
  );
  const filtered = allMatches.filter(
    (row) => effectiveFilter === 'all' || statusOf(row) === effectiveFilter
  );
  const target =
    !loadFailed && highlightTriggerId
      ? triggers.find((row) => row.triggerId === highlightTriggerId)
      : undefined;

  useLayoutEffect(() => {
    if (highlightRequest.current.id !== highlightTriggerId) {
      highlightRequest.current = { id: highlightTriggerId, applied: false };
    }
    if (target && !highlightRequest.current.applied) {
      const inSearch = allMatches.includes(target);
      const status = statusOf(target);
      if (!inSearch || status !== effectiveFilter || expandedId !== target.triggerId) {
        if (!inSearch) setQuery('');
        setFilter(status);
        setExpandedId(target.triggerId);
        return;
      }
      const row = highlightedRef.current;
      const disclosure = row?.querySelector<HTMLButtonElement>(DISCLOSURE);
      if (disclosure) {
        highlightRequest.current.applied = true;
        row?.scrollIntoView?.({ block: 'nearest' });
        disclosure.focus({ preventScroll: true });
        return;
      }
    }
    if (!loadFailed && triggers.length > 0 && filter !== effectiveFilter)
      setFilter(effectiveFilter);
    const modal = modalRef.current;
    if (!modal || modal.contains(modal.ownerDocument.activeElement)) return;
    const fallback =
      modal.querySelector<HTMLButtonElement>(`[data-expanded="true"] ${DISCLOSURE}`) ??
      modal.querySelector<HTMLButtonElement>(DISCLOSURE) ??
      closeBtnRef.current;
    fallback?.focus();
  }, [
    allMatches,
    effectiveFilter,
    expandedId,
    filter,
    highlightTriggerId,
    loadFailed,
    mutations,
    now,
    openThreadId,
    roomId,
    target,
    triggers.length,
  ]);

  const inThread = (row: RoomTrigger) =>
    openThreadId !== undefined &&
    row.targetThreadId === openThreadId &&
    (!row.targetRoomId || row.targetRoomId === roomId);
  const here = filtered.filter(inThread);
  const elsewhere = filtered.filter((row) => !inThread(row));
  const grouped = here.length > 0 && elsewhere.length > 0;
  const renderGroup = (rows: readonly RoomTrigger[], heading: string) => [
    grouped && (
      <Text
        key={`heading-${heading}`}
        as="h3"
        size="T300"
        priority="300"
        className={s.GroupHeading}
      >
        {heading}
      </Text>
    ),
    ...rows.map((trigger) => {
      const { triggerId, targetThreadId, targetRoomId } = trigger;
      const open = expandedId === triggerId;
      return (
        <RoomTriggerRow
          key={triggerId}
          trigger={trigger}
          open={open}
          grouped={grouped}
          showOffBadge={effectiveFilter === 'all'}
          highlighted={trigger === target}
          articleRef={trigger === target ? highlightedRef : undefined}
          now={now}
          formatter={formatter}
          renderOwner={renderOwner}
          onExpand={() => setExpandedId(open ? null : triggerId)}
          onOpenThread={
            targetThreadId
              ? () => onOpenThread(targetThreadId, targetRoomId ?? undefined)
              : undefined
          }
          mutation={mutations.get(triggerId)}
          onMutate={(kind) => runMutation(trigger, kind)}
          onDismissDeleteError={() => dismissDeleteError(triggerId)}
        />
      );
    }),
  ];
  const options = [
    ['active', t('roomTriggers.filterActive'), activeCount],
    ['off', t('roomTriggers.stateOff'), offCount],
    ['all', t('roomTriggers.filterAll'), triggers.length],
  ] as const;
  const clearSearch = () => setQuery('');
  const toolbar =
    !loadFailed && triggers.length > 0 ? (
      <>
        {canFilter && (
          <div role="group" aria-label={t('roomTriggers.filterLabel')} className={s.FilterBar}>
            {options.map(([value, label, count]) => (
              <button
                key={value}
                type="button"
                aria-pressed={effectiveFilter === value}
                className={classNames(
                  s.FilterPill,
                  effectiveFilter === value && s.FilterPillActive
                )}
                onClick={() => setFilter(value)}
              >
                {effectiveFilter === value && <Icon size="50" src={Icons.Check} aria-hidden />}
                <span>{label}</span>{' '}
                <span className={s.FilterCount}>{localDigits(String(count), locale)}</span>
              </button>
            ))}
          </div>
        )}
        <TextField
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          before={<Icon size="100" src={Icons.Search} aria-hidden />}
          clear={query ? { label: t('roomTriggers.clearSearch'), onClear: clearSearch } : undefined}
          ariaLabel={t('roomTriggers.searchLabel')}
          placeholder={t('roomTriggers.searchPlaceholder')}
        />
      </>
    ) : undefined;

  return (
    <RoomDialogFrame
      ref={ref}
      modalRef={modalRef}
      closeButtonRef={closeBtnRef}
      icon={TriggersIcon}
      title={t('roomTriggers.title')}
      count={!loadFailed && (!loading || triggers.length > 0) ? triggers.length : undefined}
      closeLabel={t('roomSchedules.close')}
      onClose={onClose}
      toolbar={toolbar}
    >
      {loadFailed ? (
        <RoomDialogEmpty role="alert">
          <Text size="T300">{t('roomTriggers.loadError')}</Text>
        </RoomDialogEmpty>
      ) : (
        <>
          {highlightTriggerId && !loading && !target && (
            <div role="status" className={s.NoticeBar} data-trigger-missing="">
              <Text size="T200">
                {t('roomTriggers.missingTrigger', {
                  id: revealDirectionControls(highlightTriggerId),
                })}
              </Text>
            </div>
          )}
          {filtered.length > 0 ? (
            <Box direction="Column" gap="200">
              {[
                ...renderGroup(here, t('roomSchedules.thisThread')),
                ...renderGroup(elsewhere, t('roomSchedules.elsewhereInRoom')),
              ]}
            </Box>
          ) : triggers.length > 0 ? (
            <RoomDialogEmpty
              title={t('roomTriggers.noMatches')}
              hint={t('roomTriggers.noMatchesHint')}
            >
              <Box gap="200" wrap="Wrap" justifyContent="Center">
                <KitButton onClick={clearSearch}>{t('roomTriggers.clearSearch')}</KitButton>
                {effectiveFilter !== 'all' && allMatches.length > 0 && (
                  <KitButton onClick={() => setFilter('all')}>
                    {t('roomTriggers.showAllMatches', { count: allMatches.length })}
                  </KitButton>
                )}
              </Box>
            </RoomDialogEmpty>
          ) : loading ? (
            <RoomDialogEmpty hint={t('roomTriggers.loading')} role="status" aria-busy />
          ) : (
            <RoomDialogEmpty title={t('roomTriggers.empty')} hint={t('roomTriggers.emptyHint')} />
          )}
        </>
      )}
    </RoomDialogFrame>
  );
}
