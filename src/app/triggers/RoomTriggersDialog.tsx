import { type Ref, useLayoutEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Text } from 'folds';
import { localDigits } from '../lib/localDigits';
import { RoomDialogEmpty, RoomDialogFrame } from '../ui/RoomDialogOverlay';
import { revealDirectionControls } from '../ui/directional';
import { KitButton } from '../ui/kit/Button';
import { TextField } from '../ui/kit/TextField';
import { syncScrollHeaderInset } from '../ui/page/scrollHeaderInset';
import { useOwnerMention } from '../messages/useOwnerMention';
import * as s from '../schedules/roomSchedules.css';
import {
  RoomTriggerRow,
  isExpiredOff,
  triggerKindKey,
  type TriggerMutation,
  type TriggerMutationKind,
} from './RoomTriggerRow';
import { TriggersIcon } from './TriggersIcon';
import type { RoomTrigger } from './roomTriggersApi';

type TriggerFilter = 'active' | 'off' | 'all';
const DISCLOSURE = 'button[data-trigger-toggle]';
const EXPANDED_DISCLOSURE = `[data-expanded="true"] ${DISCLOSURE}`;
const scrollDisclosureIntoView = (modal: HTMLElement, disclosure: HTMLButtonElement) => {
  syncScrollHeaderInset(modal.querySelector<HTMLElement>('[data-page-scroll-header]'));
  disclosure.scrollIntoView?.({ block: 'nearest' });
};
const statusOf = (trigger: RoomTrigger): TriggerFilter => (trigger.enabled ? 'active' : 'off');

type TriggerPins = { ids: ReadonlySet<string>; order: ReadonlyMap<string, number> };
const EMPTY_PINS: TriggerPins = { ids: new Set(), order: new Map() };
const inPinOrder = (rows: readonly RoomTrigger[], order: TriggerPins['order']) =>
  order.size
    ? [...rows].sort(
        (a, b) =>
          (order.get(a.triggerId) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(b.triggerId) ?? Number.MAX_SAFE_INTEGER)
      )
    : rows;

/** Only wake the dialog when an off trigger's Enable action needs to change. */
function useTriggerClock(triggers: readonly RoomTrigger[], loadFailed: boolean) {
  const [now, setNow] = useState(Date.now);
  useLayoutEffect(() => {
    if (loadFailed) return undefined;
    let next = Infinity;
    for (const trigger of triggers) {
      const { enabled, canManage, expiresAt } = trigger;
      if (!enabled && canManage && expiresAt !== null && !isExpiredOff(trigger, now)) {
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
  const seenHighlightId = useRef<string>(undefined);
  const dismissedHighlightId = useRef<string>(undefined);
  const pendingRevealId = useRef<string | null>(null);
  const [filter, setFilter] = useState<TriggerFilter>();
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pins, setPins] = useState(EMPTY_PINS);
  const now = useTriggerClock(triggers, loadFailed);
  const [mutations, setMutations] = useState<ReadonlyMap<string, TriggerMutation>>(() => new Map());
  const activeRequests = useRef(new Set<string>());

  const dismissHighlight = () => {
    dismissedHighlightId.current = highlightTriggerId;
  };

  const runMutation = async (trigger: RoomTrigger, kind: TriggerMutationKind) => {
    const { triggerId } = trigger;
    const requests = activeRequests.current;
    // Lock synchronously, even before React commits the pending state to the buttons.
    if (!trigger.canManage || requests.has(triggerId)) return false;
    dismissHighlight();
    requests.add(triggerId);
    if (kind === 'toggle') {
      setPins((previous) => ({
        ids: new Set(previous.ids).add(triggerId),
        // Snapshot server order once. New rows join the end without moving existing pins.
        order: previous.order.has(triggerId)
          ? previous.order
          : new Map(
              inPinOrder(triggers, previous.order).map((row, index) => [row.triggerId, index])
            ),
      }));
    }
    setMutations((previous) => new Map(previous).set(triggerId, { kind, phase: 'pending' }));
    let ok = false;
    try {
      await (kind === 'toggle'
        ? onToggleTrigger(triggerId, !trigger.enabled)
        : onDeleteTrigger(triggerId));
      ok = true;
    } catch {
      // Keep the failure for the row even if it is currently hidden or collapsed.
    } finally {
      requests.delete(triggerId);
    }
    setMutations((previous) => {
      const next = new Map(previous);
      if (ok) next.delete(triggerId);
      else
        next.set(
          triggerId,
          kind === 'toggle'
            ? { kind, phase: 'error', fromEnabled: trigger.enabled }
            : { kind, phase: 'error' }
        );
      return next;
    });
    return ok;
  };

  const dismissError = (triggerId: string, kind?: TriggerMutationKind) =>
    setMutations((previous) => {
      const state = previous.get(triggerId);
      if (state?.phase !== 'error' || (kind && state.kind !== kind)) return previous;
      const next = new Map(previous);
      next.delete(triggerId);
      return next;
    });

  useLayoutEffect(() => {
    if (!mutations.size) return;
    setMutations((previous) => {
      let next: Map<string, TriggerMutation> | undefined;
      for (const { triggerId, enabled } of triggers) {
        const mutation = previous.get(triggerId);
        if (
          mutation?.kind === 'toggle' &&
          mutation.phase === 'error' &&
          mutation.fromEnabled !== enabled
        ) {
          (next ??= new Map(previous)).delete(triggerId);
        }
      }
      return next ?? previous;
    });
  }, [mutations, triggers]);

  const activeCount = triggers.filter((trigger) => trigger.enabled).length;
  const offCount = triggers.length - activeCount;
  const canFilter = activeCount > 0 && offCount > 0;
  const effectiveFilter: TriggerFilter = canFilter ? (filter ?? 'active') : 'all';

  const searchText = query.trim();
  const allMatches = useMemo(() => {
    if (!searchText) return triggers;
    const needle = searchText.toLocaleLowerCase(locale);
    const idNeedle = searchText.toLowerCase();
    return triggers.filter(
      (row) =>
        [row.description, t(triggerKindKey(row.kind)), row.prompt].some((value) =>
          value?.toLocaleLowerCase(locale).includes(needle)
        ) ||
        [
          row.triggerId,
          row.agent,
          row.scriptCheck?.executingAgent,
          row.ownerUserId,
          row.sourceId,
        ].some((value) => value?.toLowerCase().includes(idNeedle))
    );
  }, [locale, searchText, t, triggers]);
  const filtered = inPinOrder(
    allMatches.filter(
      (row) =>
        effectiveFilter === 'all' ||
        statusOf(row) === effectiveFilter ||
        pins.ids.has(row.triggerId)
    ),
    pins.order
  );
  const target =
    !loadFailed && highlightTriggerId
      ? triggers.find((row) => row.triggerId === highlightTriggerId)
      : undefined;

  useLayoutEffect(() => {
    // A single-status list looks unfiltered; keep it on All when both statuses appear.
    const filterChanged = !loadFailed && triggers.length > 0 && filter !== effectiveFilter;
    if (filterChanged) setFilter(effectiveFilter);
    const modal = modalRef.current;
    if (seenHighlightId.current !== highlightTriggerId) {
      seenHighlightId.current = highlightTriggerId;
      dismissedHighlightId.current = undefined;
      if (highlightTriggerId) pendingRevealId.current = highlightTriggerId;
    }
    const revealExpanded =
      expandedId !== null &&
      (pendingRevealId.current === expandedId || (filterChanged && filter !== undefined));
    pendingRevealId.current = null;
    if (modal && target && dismissedHighlightId.current !== target.triggerId) {
      const inSearch = allMatches.includes(target);
      const status = statusOf(target);
      const needsStatus = effectiveFilter !== 'all' && status !== effectiveFilter;
      if (!inSearch || needsStatus || expandedId !== target.triggerId) {
        if (!inSearch) setQuery('');
        if (needsStatus) setFilter(status);
        setExpandedId(target.triggerId);
        pendingRevealId.current = target.triggerId;
        return;
      }
      if (revealExpanded || !modal.contains(modal.ownerDocument.activeElement)) {
        const disclosure = modal.querySelector<HTMLButtonElement>(
          `[data-highlighted="true"] ${DISCLOSURE}`
        );
        if (disclosure) {
          scrollDisclosureIntoView(modal, disclosure);
          disclosure.focus({ preventScroll: true });
          return;
        }
      }
    }
    if (!modal) return;
    const active = modal.ownerDocument.activeElement;
    const focusLost = !modal.contains(active);
    if (!revealExpanded && !focusLost) return;
    const expandedDisclosure = modal.querySelector<HTMLButtonElement>(EXPANDED_DISCLOSURE);
    if (revealExpanded && expandedDisclosure) {
      scrollDisclosureIntoView(modal, expandedDisclosure);
      if (
        active instanceof HTMLElement &&
        active !== expandedDisclosure &&
        expandedDisclosure.closest('[data-expanded="true"]')?.contains(active)
      ) {
        active.scrollIntoView?.({ block: 'nearest' });
      }
    }
    if (focusLost) {
      (expandedDisclosure ?? closeBtnRef.current)?.focus();
    }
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
    pins,
    roomId,
    target,
    triggers.length,
  ]);

  const inThread = (row: RoomTrigger) =>
    row.targetThreadId === openThreadId && (!row.targetRoomId || row.targetRoomId === roomId);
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
          showOffBadge={effectiveFilter === 'all' || pins.ids.has(triggerId)}
          showOnBadge={effectiveFilter === 'off' && pins.ids.has(triggerId)}
          highlighted={trigger === target}
          now={now}
          formatter={formatter}
          renderOwner={renderOwner}
          onExpand={() => {
            dismissHighlight();
            if (expandedId) dismissError(expandedId);
            const next = open ? null : triggerId;
            pendingRevealId.current = next;
            setExpandedId(next);
          }}
          onOpenThread={
            targetThreadId
              ? () => onOpenThread(targetThreadId, targetRoomId ?? undefined)
              : undefined
          }
          mutation={mutations.get(triggerId)}
          onMutate={(kind) => runMutation(trigger, kind)}
          onDismissDeleteError={() => dismissError(triggerId, 'delete')}
        />
      );
    }),
  ];
  const options = [
    ['active', t('roomTriggers.filterActive'), activeCount],
    ['off', t('roomTriggers.stateOff'), offCount],
    ['all', t('roomTriggers.filterAll'), triggers.length],
  ] as const;
  const updateSearch = (value: string) => {
    dismissHighlight();
    setQuery(value);
  };
  const clearSearch = () => updateSearch('');
  const selectFilter = (value: TriggerFilter) => {
    dismissHighlight();
    setFilter(value);
    setPins(EMPTY_PINS);
  };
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
                onClick={() => selectFilter(value)}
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
          onChange={(event) => updateSearch(event.currentTarget.value)}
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
            <div role="status" className={s.NoticeBar}>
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
                {allMatches.length > 0 && (
                  <KitButton onClick={() => selectFilter('all')}>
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
