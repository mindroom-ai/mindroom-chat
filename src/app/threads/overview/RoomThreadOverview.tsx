import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Icon, Icons, type IconSrc, Text, Tooltip, toRem } from 'folds';
import { TooltipProvider } from '../../ui/directional';
import { useTranslation } from 'react-i18next';
import {
  IconLock,
  IconLockOpen,
  IconMessages,
  IconSortAscending,
  IconSortDescending,
} from '@tabler/icons-react';
import classNames from 'classnames';
import { useLiquidGlass } from '../../ui/glass/liquid/useLiquidGlass';
import * as css from './RoomThreadOverview.css';
import { ThreadLayoutPill } from './ThreadLayoutPill';
import { ThreadTimeFilter } from './ThreadTimeFilter';
import { UnifiedFiltersPopover } from './UnifiedFiltersPopover';
import { ActiveFilterChips } from './ActiveFilterChips';
import { resolveSelectedPersonLabels, type ThreadPeopleFilterProps } from './ThreadPeopleFilter';
import { ToolbarPopover } from './ToolbarPopover';
import type { CompactThreadLayout } from './compactRoomSections';
import type { RoomsFacet, ThreadFilterView, UpdateThreadFilters } from './threadFilterFacets';
import { localDigits } from '../../lib/localDigits';
import type {
  ThreadFilterState,
  ThreadFilterKey,
  StatusCounts,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  hasActiveThreadFilters,
  hasSearchOnlyThreadFilters,
  showsFilteredEmptyState,
  normalizeThreadSearchText,
  serializeThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  applyParsedThreadFilterQuery,
  parseThreadFilterQuery,
  serializeThreadFilterQuery,
} from '../../event-store/threads/threadFilterDsl';

// How long a filter change's summary stays in the live region.
const SPOKEN_SUMMARY_MS = 5_000;
const VISUALLY_HIDDEN = {
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0,0,0,0)',
} as const;

export type { ThreadFilterState, ThreadFilterKey };

// ─── ThreadInfoPopover ──────────────────────────────────────────────────────

const STATUS_LABEL_KEYS = {
  resolved: 'thread.status.resolved',
  snoozed: 'thread.status.snoozed',
  streaming: 'thread.status.streaming',
  scheduled: 'thread.status.scheduled',
  unread: 'thread.status.unread',
  idle: 'thread.status.idle',
} as const satisfies Record<ThreadFilterKey, string>;

function ThreadInfoPopover({
  statusCounts,
  tagCounts,
  threadCount,
  totalThreadCount,
}: {
  statusCounts?: StatusCounts;
  tagCounts?: Record<string, number>;
  threadCount: number;
  totalThreadCount: number;
}) {
  const { t, i18n } = useTranslation();
  const digits = (count: number) => localDigits(String(count), i18n.language);
  const tagEntries = tagCounts ? Object.entries(tagCounts).sort((a, b) => b[1] - a[1]) : [];
  const isFiltered = threadCount !== totalThreadCount;

  return (
    <ToolbarPopover
      name="info"
      label={`${t('thread.stats.aria')}: ${t('thread.stats.threadCount', { count: threadCount })}`}
      className={css.InfoPopover}
      buttonData={{ 'data-thread-count': 'true' }}
      trigger={
        <>
          <IconMessages size={14} stroke={1.8} aria-hidden="true" />
          <Text
            size="T200"
            className={css.CompactCountValue}
            data-reserve={digits(totalThreadCount)}
          >
            {digits(threadCount)}
          </Text>
        </>
      }
    >
      {() => (
        <>
          <Text size="T200" style={{ fontWeight: 600, marginBottom: toRem(4) }}>
            {isFiltered
              ? t('thread.stats.showing', { shown: threadCount, total: totalThreadCount })
              : t('thread.stats.threadCount', { count: totalThreadCount })}
          </Text>
          {statusCounts &&
            (Object.keys(STATUS_LABEL_KEYS) as ThreadFilterKey[]).map((key) => (
              <div key={key} className={css.InfoStatRow}>
                <Text size="T200">{t(STATUS_LABEL_KEYS[key])}</Text>
                <Text size="T200">{digits(statusCounts[key])}</Text>
              </div>
            ))}
          {tagEntries.length > 0 && (
            <>
              <div className={css.InfoSectionDivider} />
              <Text size="T200" style={{ fontWeight: 600, marginBottom: toRem(2) }}>
                {t('thread.stats.tags')}
              </Text>
              {tagEntries.map(([tag, count]) => (
                <div key={tag} className={css.InfoStatRow}>
                  <Text size="T200">{tag}</Text>
                  <Text size="T200">{digits(count)}</Text>
                </div>
              ))}
            </>
          )}
        </>
      )}
    </ToolbarPopover>
  );
}

// ─── ThreadSearchBar ────────────────────────────────────────────────────────

function ThreadSearchBar({
  searchQuery,
  filtering,
  onSearchQueryChange,
}: {
  searchQuery: string;
  /** The query filters by something no other control shows, so the button lights up. */
  filtering: boolean;
  onSearchQueryChange: (query: string) => void;
}) {
  const { t } = useTranslation();
  // Collapsed until asked for, even while a query filters; the button then shows that it does.
  const [expanded, setExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleToggle = useCallback(() => {
    setExpanded((prev) => {
      if (!prev) {
        setTimeout(() => inputRef.current?.focus(), 0);
      }
      return !prev;
    });
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (searchQuery.length === 0) {
          setExpanded(false);
        }
      }
    },
    [searchQuery]
  );

  return (
    <div className={css.SearchContainer} data-search-bar="true">
      <TooltipProvider
        position="Bottom"
        align="Center"
        tooltip={
          <Tooltip style={{ maxWidth: toRem(160) }}>
            <Text size="T200">{t('mindroomUi.threads.roomThreadOverview.searchThreads')}</Text>
          </Tooltip>
        }
      >
        {(triggerRef) => (
          <button
            ref={triggerRef}
            type="button"
            className={classNames(css.InfoButton, filtering && css.SearchButtonFiltering)}
            onClick={handleToggle}
            aria-label={t('mindroomUi.threads.roomThreadOverview.searchThreads')}
            aria-expanded={expanded}
            data-search-toggle="true"
          >
            <Icon size="50" src={Icons.Search} />
          </button>
        )}
      </TooltipProvider>
      {expanded && (
        <input
          ref={inputRef}
          type="text"
          className={css.SearchInput}
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('mindroomUi.threads.roomThreadOverview.searchThreads2')}
          aria-label={t('mindroomUi.threads.roomThreadOverview.searchThreads')}
          data-search-input="true"
        />
      )}
    </div>
  );
}

// ─── RoomThreadOverview ──────────────────────────────────────────────────────

export type RoomThreadOverviewProps = {
  hasMindroomAgents: boolean;
  view?: ThreadFilterView;
  threadCount: number;
  totalThreadCount: number;
  statusCounts?: StatusCounts;
  tagCounts?: Record<string, number>;
  state: ThreadFilterState;
  availableTags: string[];
  isThreadSortFrozen?: boolean;
  onSortDirectionChange: () => void;
  onToggleThreadSortFreeze: () => void;
  onToggleForMe?: () => void;
  onReset: () => void;
  onUpdateFilters?: UpdateThreadFilters;
  onAddTag: (tag: string) => void;
  onRemoveTag: (tag: string) => void;
  onClearTags: () => void;
  onSearchQueryChange: (query: string) => void;
  roomsFacet?: RoomsFacet;
  peopleFacet?: ThreadPeopleFilterProps;
  layout?: CompactThreadLayout;
  showColumns?: boolean;
  onSelectLayout?: (layout: CompactThreadLayout) => void;
  /** Suppress the inline empty-filter row when the room canvas renders its own empty state. */
  hideEmptyState?: boolean;
};

const noop = () => {};

/** A filter-bar toggle that shows only its icon on a narrow bar. */
function ThreadBarToggle({
  label,
  hint,
  icon,
  on,
  onToggle,
}: {
  label: string;
  hint: string;
  icon: IconSrc;
  on: boolean;
  onToggle: () => void;
}) {
  return (
    <TooltipProvider
      position="Bottom"
      align="Center"
      tooltip={
        <Tooltip style={{ maxWidth: toRem(220) }}>
          <Text size="T200">{hint}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <button
          ref={triggerRef}
          type="button"
          className={classNames(css.SortButton, on && css.SortButtonActive)}
          aria-pressed={on}
          onClick={onToggle}
          aria-label={label}
        >
          <Icon size="100" src={icon} aria-hidden="true" />
          <Text size="T200" className={css.BarToggleLabel}>
            {label}
          </Text>
        </button>
      )}
    </TooltipProvider>
  );
}

function ThreadSortControl({
  state,
  onChange,
}: {
  state: ThreadFilterState;
  onChange: () => void;
}) {
  const { t } = useTranslation();
  const sortLabel =
    state.sortBy === 'natural'
      ? t('mindroomUi.threads.roomThreadOverview.natural')
      : t('mindroomUi.threads.roomThreadOverview.lastReply');

  return (
    <TooltipProvider
      position="Bottom"
      align="Center"
      tooltip={
        <Tooltip style={{ maxWidth: toRem(220) }}>
          <Text size="T200">{sortLabel}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <button
          ref={triggerRef}
          type="button"
          className={css.SortButton}
          onClick={onChange}
          aria-label={sortLabel}
          data-sort-by={state.sortBy}
          data-sort-direction={state.sortDirection}
        >
          {state.sortBy === 'natural' ? (
            <Text size="T200">{t('mindroomUi.threads.roomThreadOverview.natural')}</Text>
          ) : (
            <>
              <Text size="T200">{t('mindroomUi.threads.roomThreadOverview.lastReply')}</Text>
              {state.sortDirection === 'desc' ? (
                <IconSortDescending size={14} stroke={1.8} aria-hidden="true" />
              ) : (
                <IconSortAscending size={14} stroke={1.8} aria-hidden="true" />
              )}
            </>
          )}
        </button>
      )}
    </TooltipProvider>
  );
}

export function RoomThreadOverview({
  hasMindroomAgents,
  view = 'threads',
  threadCount,
  totalThreadCount,
  statusCounts,
  tagCounts,
  state,
  availableTags,
  isThreadSortFrozen = false,
  onSortDirectionChange,
  onToggleThreadSortFreeze,
  onToggleForMe,
  onReset,
  onUpdateFilters = noop,
  onAddTag,
  onRemoveTag,
  onClearTags,
  onSearchQueryChange,
  roomsFacet,
  peopleFacet,
  layout = 'list',
  showColumns = false,
  onSelectLayout,
  hideEmptyState = false,
}: RoomThreadOverviewProps) {
  const glassRef = useLiquidGlass<HTMLDivElement>();
  const { t } = useTranslation();
  const filtersActive = hasActiveThreadFilters(state);
  const grouped = layout !== 'list';
  const canonicalSearchQuery = hasMindroomAgents
    ? serializeThreadFilterQuery(state)
    : state.freeText;
  const personLabels =
    peopleFacet && state.people?.length
      ? resolveSelectedPersonLabels(peopleFacet.rooms ?? [peopleFacet.room], state.people)
      : undefined;
  const [searchQueryDraft, setSearchQueryDraft] = useState(canonicalSearchQuery);
  const pendingSearchCanonicalRef = useRef<string>(undefined);

  useEffect(() => {
    if (pendingSearchCanonicalRef.current === canonicalSearchQuery) {
      pendingSearchCanonicalRef.current = undefined;
      return;
    }
    pendingSearchCanonicalRef.current = undefined;
    setSearchQueryDraft(canonicalSearchQuery);
  }, [canonicalSearchQuery]);
  const handleSort = useCallback(() => {
    onSortDirectionChange();
  }, [onSortDirectionChange]);

  const handleSearch = useCallback(
    (query: string) => {
      setSearchQueryDraft(query);
      pendingSearchCanonicalRef.current = hasMindroomAgents
        ? serializeThreadFilterQuery(
            applyParsedThreadFilterQuery(state, parseThreadFilterQuery(query))
          )
        : normalizeThreadSearchText(query);
      onSearchQueryChange(query);
    },
    [hasMindroomAgents, onSearchQueryChange, state]
  );

  const countSummary = filtersActive
    ? t('mindroomUi.threads.roomThreadOverview.showingFilteredThreads', {
        count: threadCount,
        total: totalThreadCount,
      })
    : t('mindroomUi.threads.roomThreadOverview.showingAllThreads', {
        count: threadCount,
      });
  const filterSummary = state.forMe
    ? t('mindroomUi.threads.roomThreadOverview.forMeSummary', { summary: countSummary })
    : countSummary;
  const liveSummary = isThreadSortFrozen
    ? t('mindroomUi.threads.roomThreadOverview.sortLockedSummary', {
        summary: filterSummary,
      })
    : filterSummary;
  // The live region speaks when the person changes the filters or the sort, not each time a
  // message moves the count, and empties again after a while; the summary itself stays readable.
  const filterKey = JSON.stringify([serializeThreadFilterState(state), isThreadSortFrozen, layout]);
  const spokenFilterKey = useRef(filterKey);
  const [spokenSummary, setSpokenSummary] = useState('');
  useEffect(() => {
    if (spokenFilterKey.current === filterKey) return;
    spokenFilterKey.current = filterKey;
    setSpokenSummary(liveSummary);
  }, [filterKey, liveSummary]);
  useEffect(() => {
    if (!spokenSummary) return undefined;
    const timer = setTimeout(() => setSpokenSummary(''), SPOKEN_SUMMARY_MS);
    return () => clearTimeout(timer);
  }, [spokenSummary]);
  const freezeLabel = isThreadSortFrozen
    ? t('mindroomUi.threads.roomThreadOverview.unlockSortOrder', {
        sort:
          state.sortBy === 'natural'
            ? t('mindroomUi.threads.roomThreadOverview.natural')
            : t('mindroomUi.threads.roomThreadOverview.lastReply'),
      })
    : t('mindroomUi.threads.roomThreadOverview.lockSortOrder', {
        sort:
          state.sortBy === 'natural'
            ? t('mindroomUi.threads.roomThreadOverview.natural')
            : t('mindroomUi.threads.roomThreadOverview.lastReply'),
      });

  const liveRegion = (
    <>
      <div style={VISUALLY_HIDDEN}>{liveSummary}</div>
      <div aria-live="polite" aria-atomic="true" style={VISUALLY_HIDDEN}>
        {spokenSummary}
      </div>
    </>
  );

  // Only when a filter hides threads: a Compact room with none yet has its Unresolved filter on.
  const emptyFilteredState = !hideEmptyState &&
    showsFilteredEmptyState(threadCount, totalThreadCount, state) && (
      <div className={css.EmptyState}>
        <Text size="T200">
          {t('mindroomUi.threads.roomThreadOverview.noThreadsMatchCurrentFilters')}
        </Text>
        <button
          type="button"
          className={css.ResetLink}
          onClick={onReset}
          aria-label={t('mindroomUi.threads.roomThreadOverview.resetAllThreadFilters')}
        >
          <Text size="T200">{t('mindroomUi.threads.roomThreadOverview.reset')}</Text>
        </button>
      </div>
    );

  const forMeSwitch = onToggleForMe && (
    <ThreadBarToggle
      label={t('threadNav.forMe')}
      hint={t('threadNav.roomForMeHint')}
      icon={Icons.User}
      on={state.forMe === true}
      onToggle={onToggleForMe}
    />
  );

  return (
    <Box
      ref={glassRef}
      className={css.Overview}
      direction="Column"
      gap="200"
      data-room-thread-overview="true"
    >
      {liveRegion}
      {/* Single-line toolbar */}
      <div
        className={css.ToolbarHeader}
        role="toolbar"
        aria-label={t('mindroomUi.threads.roomThreadOverview.threadFilters')}
      >
        <ThreadInfoPopover
          statusCounts={statusCounts}
          tagCounts={tagCounts}
          threadCount={threadCount}
          totalThreadCount={totalThreadCount}
        />
        {onSelectLayout && (
          <ThreadLayoutPill layout={layout} showColumns={showColumns} onSelect={onSelectLayout} />
        )}
        {!grouped && <ThreadSortControl state={state} onChange={handleSort} />}
        {!grouped && state.sortBy !== 'natural' && (
          <TooltipProvider
            position="Bottom"
            align="Center"
            tooltip={
              <Tooltip style={{ maxWidth: toRem(220) }}>
                <Text size="T200">{freezeLabel}</Text>
              </Tooltip>
            }
          >
            {(lockAnchor) => (
              <button
                type="button"
                ref={lockAnchor}
                className={classNames(
                  css.ToggleButton,
                  isThreadSortFrozen && css.PauseButtonActive
                )}
                aria-label={freezeLabel}
                aria-pressed={isThreadSortFrozen}
                onClick={onToggleThreadSortFreeze}
                data-thread-sort-freeze="true"
              >
                {isThreadSortFrozen ? (
                  <IconLockOpen size={14} stroke={1.8} aria-hidden="true" />
                ) : (
                  <IconLock size={14} stroke={1.8} aria-hidden="true" />
                )}
              </button>
            )}
          </TooltipProvider>
        )}
        {forMeSwitch}
        <ThreadTimeFilter
          value={state.time}
          onChange={(time) => onUpdateFilters((prev) => ({ ...prev, time }))}
        />
        <UnifiedFiltersPopover
          state={state}
          view={view}
          grouped={grouped}
          roomsFacet={roomsFacet}
          peopleFacet={peopleFacet}
          tagsFacet={{
            tags: availableTags,
            counts: tagCounts,
            selected: state.tags,
            onAdd: onAddTag,
            onRemove: onRemoveTag,
            onClear: onClearTags,
          }}
          onUpdate={onUpdateFilters}
        />
        <ThreadSearchBar
          searchQuery={searchQueryDraft}
          filtering={hasSearchOnlyThreadFilters(state)}
          onSearchQueryChange={handleSearch}
        />
      </div>
      <ActiveFilterChips
        state={state}
        view={view}
        grouped={grouped}
        roomsFacet={roomsFacet}
        personLabels={personLabels}
        onUpdate={onUpdateFilters}
        onClear={onReset}
      />
      {emptyFilteredState}
    </Box>
  );
}
