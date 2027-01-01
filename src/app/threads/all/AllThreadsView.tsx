import { useCompactHistoryAtEnd } from '../overview/useCompactHistoryAtEnd';
import { useThreadListFind } from '../overview/useThreadListFind';
import { Activity, useCallback, useMemo, useRef, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Text, config } from 'folds';
import { useLocation } from 'react-router-dom';
import { historyPageOf, isSpaceThreadsPage } from '../../routes/historyStack';
import { getSpaceThreadsSearchParams } from '../../routes/pathSearchParam';
import {
  getPendingThreadOriginFromHistoryState,
  getRoomThreadExitTargetFromHistoryState,
} from '../../routes/roomNavigateState';
import { addTagFilter, removeTagFilter } from '../../event-store/threads/roomThreadOverviewModel';
import type { ScopeRuleId } from '../../event-store/threads/threadFilterScope';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
import { usePanePaused, usePassivePeek } from '../../lib/hooks/usePaneCollapsed';
import { FilterBarSlot } from '../../ui/FilterBarSlot';
import { NoticeSlot } from '../../ui/noticeSlots';
import { Page } from '../../ui/page/Page';
import { footerInset } from '../../ui/styles/RoomOverlay.css';
import { ROOM_OVERVIEW_HEIGHT } from '../../ui/styles/threadHeaderInset';
import { RoomThreadOverview } from '../overview/RoomThreadOverview';
import type { CompactThreadLayout } from '../overview/compactRoomSections';
import { isNeedsYouEmptyFiltered } from '../overview/compactThreadSections';
import { useCompactColumnsAvailable } from '../overview/useCompactColumnsAvailable';
import { AllThreadsComposer } from './AllThreadsComposer';
import { AllThreadsHeader } from './AllThreadsHeader';
import { AllThreadsList, AllThreadsNotice } from './AllThreadsList';
import { ScopeRoomFilter } from './ScopeRoomFilter';
import { getScopeRuleLabel, SCOPE_GROUP_LABELS, toggleScopeRule } from './roomScopeGroups';
import type { AllThreadsScope } from './roomCatalog';
import { useAllThreadsCardReturn } from './useAllThreadsCardReturn';
import { useAllThreadsController, type AllThreadsSessionMemory } from './useAllThreadsController';
import * as overviewCss from '../overview/RoomThreadOverview.css';
import { InlineAction } from '../../ui/kit/InlineAction';
import * as css from './SpaceThreads.css';

const FOOTER_HEIGHT = '--room-footer-height';

const insetsFor = (memory: AllThreadsSessionMemory, scopeKey: string) =>
  memory.insets?.scopeKey === scopeKey ? memory.insets : undefined;

const rememberInsets = (memory: AllThreadsSessionMemory, scopeKey: string) =>
  insetsFor(memory, scopeKey) ?? (memory.insets = { scopeKey });

export function AllThreadsView({ scope }: { scope: AllThreadsScope }) {
  const { t } = useTranslation();
  const passive = usePassivePeek();
  const paused = usePanePaused();
  const location = useLocation();
  // The phone keeps this same list behind a thread opened from it. While parked, use its
  // recorded origin rather than reading the open thread's search parameters.
  const exitPath = passive
    ? (getRoomThreadExitTargetFromHistoryState({ usr: location.state })?.exitPath ??
      getPendingThreadOriginFromHistoryState({ usr: location.state })?.exitPath)
    : undefined;
  const threadsLocation = exitPath ? historyPageOf(exitPath) : location;
  const needsYouOutside =
    scope.kind === 'space' &&
    isSpaceThreadsPage(threadsLocation) &&
    getSpaceThreadsSearchParams(new URLSearchParams(threadsLocation.search)).needsYouOutside
      ? scope.space.roomId
      : undefined;
  const outsideView = needsYouOutside !== undefined;
  const {
    threadMembers,
    scopeKey,
    scopeActive,
    draftKey,
    hasDraft,
    rooms,
    roomsById,
    scopeGroups,
    hasMindroomAgents,
    result,
    activeRoomIds,
    displayKeys,
    matchedRoomIds,
    roomLatestActivityTs,
    compactSections,
    pinnedKeys,
    sectionsEnabled,
    snoozeNow,
    metaVersion,
    isSettled,
    isDiscoveryCurrent,
    listActivationPending,
    countPending,
    hideCountTotal,
    showLoading,
    emptyKey,
    allIgnored,
    hideEmptyState,
    effectiveSortFreezeState,
    sortControlSignature,
    setThreadSortFreezeState,
    updateFilter,
    updateCompactSections,
    resetFilters,
    applyView,
    getCurrentViewState,
    search,
    flushSearch,
    searchResetKey,
    handleOpenThread,
    handleThreadCreated,
    sessionMemory,
    scrollMemory,
    checkpoint,
  } = useAllThreadsController(scope, needsYouOutside);
  const pageRef = useRef<HTMLDivElement>(null);
  const onViewport = useAllThreadsCardReturn({
    hostRef: pageRef,
    ids: displayKeys,
    settled: isSettled,
    enabled: !paused,
    isDiscoveryCurrent,
    onViewport: checkpoint.onViewport,
  });
  const showOverview = !outsideView && (rooms.length > 0 || scopeActive);
  const showComposer = showOverview || (!outsideView && hasDraft);
  // Seed the keyed owner only once. React leaves subsequent DOM measurements in place.
  const style = useMemo(() => {
    const hint = insetsFor(sessionMemory, scopeKey);
    return {
      [ROOM_OVERVIEW_HEIGHT]: hint?.toolbar ? `${hint.toolbar}px` : undefined,
      [FOOTER_HEIGHT]: hint?.footer ? `${hint.footer}px` : undefined,
    } as CSSProperties;
  }, [scopeKey, sessionMemory]);
  const rememberToolbar = useCallback(
    (height: number) => {
      rememberInsets(sessionMemory, scopeKey).toolbar = height;
    },
    [scopeKey, sessionMemory]
  );
  const watchOverlays = useCallback(
    (anchor: HTMLSpanElement | null) => {
      const area = anchor?.parentElement;
      if (!area) return undefined;
      // Clear absent overlays on setup, not on teardown while the departing list still needs them.
      if (!showOverview) area.style.removeProperty(ROOM_OVERVIEW_HEIGHT);
      const dock = showComposer
        ? area.querySelector<HTMLElement>(':scope > [data-space-composer]')
        : null;
      if (!dock) {
        area.style.removeProperty(FOOTER_HEIGHT);
        return undefined;
      }
      // Measure after the toolbar (which can cap the dock), before the list restores its scroll.
      const measure = () => {
        const height = dock.offsetHeight;
        if (!height) return;
        const value = `${height}px`;
        if (area.style.getPropertyValue(FOOTER_HEIGHT) !== value) {
          area.style.setProperty(FOOTER_HEIGHT, value);
        }
        rememberInsets(sessionMemory, scopeKey).footer = height;
      };
      measure();
      const observer =
        typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
      observer?.observe(dock, { box: 'border-box' });
      return () => observer?.disconnect();
    },
    [scopeKey, sessionMemory, showComposer, showOverview]
  );
  useCompactHistoryAtEnd({
    enabled: scope.kind === 'space' && !paused && !outsideView,
    roomId: scopeKey,
    hostRef: pageRef,
    canPaginateBack: checkpoint.hasMore,
    paginateBack: checkpoint.loadMore,
  });
  const find = useThreadListFind({
    containerRef: pageRef,
    enabled: !paused && showOverview,
    scopeKey,
    flushSearch,
  });
  const columnsAvailable = useCompactColumnsAvailable(pageRef);
  const columnsOffered = hasMindroomAgents && columnsAvailable;
  const columnsEnabled = sectionsEnabled && columnsOffered && compactSections.columns;
  const { memberLookupRooms, hydratePeopleRooms, loadedMembersVersion, onRoomMounted } =
    threadMembers;
  const { effectiveFilterState } = result;
  const { scope: scopeRules, resolved, sortBy, sortDirection, statusMode } = effectiveFilterState;
  const layout: CompactThreadLayout = columnsEnabled
    ? 'columns'
    : sectionsEnabled
      ? 'group'
      : 'list';
  const labelOf = (id: ScopeRuleId) =>
    getScopeRuleLabel(id, scopeGroups.options, (group) => t(SCOPE_GROUP_LABELS[group]));
  const roomsFacet =
    scopeGroups.spaces.length > 0 || scopeGroups.categories.length > 0 || scopeActive
      ? {
          labelOf,
          panel: (
            <ScopeRoomFilter
              appWide={outsideView || scope.kind === 'all'}
              groups={scopeGroups}
              labelOf={labelOf}
              rules={scopeRules}
              roomCounts={countPending ? undefined : result.roomCounts}
              onToggle={(id, mode) =>
                updateFilter((prev) => ({ ...prev, scope: toggleScopeRule(prev.scope, mode, id) }))
              }
            />
          ),
        }
      : undefined;
  return (
    <Page ref={pageRef} data-space-threads-page={scope.kind === 'space' ? scopeKey : undefined}>
      <AllThreadsHeader
        scope={scope}
        needsYouOutside={needsYouOutside}
        activeRoomCount={activeRoomIds.length}
        totalRoomCount={rooms.length}
      />

      <div key={scopeKey} className={css.ThreadPage} style={style}>
        {showOverview && (
          <FilterBarSlot parentOwnsInset onHeight={rememberToolbar}>
            <RoomThreadOverview
              crossRoomDsl
              view="space"
              roomsFacet={roomsFacet}
              savedViewsControls={{
                // Natural timeline order is room-only.
                onApplyView: (state) =>
                  applyView(state.sortBy === 'natural' ? { ...state, sortBy: 'lastReply' } : state),
                getCurrentViewState,
              }}
              peopleFacet={{
                rooms: memberLookupRooms,
                onShown: hydratePeopleRooms,
                membersVersion: loadedMembersVersion,
                records: result.scopedRecords,
                countPending,
                selected: effectiveFilterState.people,
                onToggle: (userId) =>
                  updateFilter((prev) => ({
                    ...prev,
                    people: toggleThreadPerson(prev.people, userId),
                  })),
              }}
              hasMindroomAgents={hasMindroomAgents}
              threadCount={displayKeys.length}
              countPending={countPending}
              hideCountTotal={hideCountTotal}
              totalThreadCount={result.scopedTotalCount}
              statusCounts={result.statusCounts}
              ignoredCount={result.ignoredCount}
              hideEmptyState={hideEmptyState}
              tagCounts={result.tagCounts}
              state={result.effectiveFilterState}
              availableTags={Object.keys(result.tagCounts)}
              isThreadSortFrozen={Boolean(effectiveSortFreezeState)}
              onSortDirectionChange={() => {
                setThreadSortFreezeState(null);
                updateFilter((prev) => ({
                  ...prev,
                  sortBy: 'lastReply',
                  sortDirection: prev.sortDirection === 'desc' ? 'asc' : 'desc',
                }));
              }}
              onToggleThreadSortFreeze={() =>
                setThreadSortFreezeState((cur) =>
                  cur
                    ? null
                    : {
                        controlSignature: sortControlSignature,
                        orderedRootIds: result.orderedKeys,
                      }
                )
              }
              onToggleForMe={() => updateFilter((prev) => ({ ...prev, forMe: !prev.forMe }))}
              showAgentsOnlyToggle={hasMindroomAgents}
              onReset={resetFilters}
              onAddTag={(tag) => updateFilter((prev) => addTagFilter(prev, tag))}
              onRemoveTag={(tag) => updateFilter((prev) => removeTagFilter(prev, tag))}
              onUpdateFilters={updateFilter}
              onSearchQueryChange={search}
              searchRef={find.searchRef}
              onSearchSubmit={find.submitSearch}
              onSearchToggleCollapse={find.concealSearch}
              onSearchEscape={find.escapeSearch}
              searchResetKey={searchResetKey}
              layout={layout}
              showColumns={columnsOffered}
              onSelectLayout={
                hasMindroomAgents
                  ? (nextLayout) =>
                      updateCompactSections({ type: 'SET_LAYOUT', layout: nextLayout })
                  : undefined
              }
            />
            {/* Keep the reset below the controls, within the measured inset. */}
            {allIgnored && (
              <div className={overviewCss.EmptyState} data-space-threads-empty="all-ignored">
                <Text size="T200">{t('allThreads.allIgnored')}</Text>
                <InlineAction
                  className={overviewCss.ResetLink}
                  onClick={() => updateFilter((prev) => ({ ...prev, ignored: 'any' }))}
                >
                  <Text size="T200">{t('threadFilters.showIgnored')}</Text>
                </InlineAction>
              </div>
            )}
          </FilterBarSlot>
        )}
        <span ref={watchOverlays} hidden />
        {listActivationPending && showLoading && (
          <AllThreadsNotice message={t('spaceThreads.loading')} loading />
        )}
        <Activity mode={listActivationPending ? 'hidden' : 'visible'}>
          <AllThreadsList
            key={checkpoint.coldPosition ? 'cold-position' : scopeKey}
            findListRef={find.listRef}
            freeText={effectiveFilterState.freeText}
            entryKeys={displayKeys}
            entryByKey={result.entryByKey}
            sections={sectionsEnabled ? result.sections : undefined}
            emptyNeedsYouFiltered={isNeedsYouEmptyFiltered(effectiveFilterState)}
            needsYouActivityTs={sectionsEnabled ? result.needsYouActivityTs : undefined}
            foldedSections={compactSections.folded}
            sectionOrder={compactSections.order}
            columns={columnsEnabled}
            expandDone={resolved === 'include' && statusMode !== 'or'}
            timeBands={
              sortBy === 'lastReply' && sortDirection === 'desc' && !effectiveSortFreezeState
            }
            isSettled={isSettled}
            countPending={countPending}
            filterScopeKey={sortControlSignature}
            ignoredFilter={effectiveFilterState.ignored}
            onToggleSectionFold={(id) => updateCompactSections({ type: 'TOGGLE_FOLD', id })}
            onReorderSections={(order) =>
              updateCompactSections({ type: 'REORDER_SECTIONS', order })
            }
            roomsById={roomsById}
            pinnedKeys={pinnedKeys}
            showRoomBadge={outsideView || scope.kind === 'all' || activeRoomIds.length > 1}
            snoozeNow={snoozeNow}
            metaVersion={metaVersion}
            loadedMembersVersion={loadedMembersVersion}
            onRoomMounted={onRoomMounted}
            appWide={outsideView || scope.kind === 'all'}
            showLoading={showLoading}
            emptyKey={
              outsideView && isSettled && displayKeys.length === 0 ? 'outside-needs-you' : emptyKey
            }
            scrollMemory={scrollMemory}
            cachedRoots={checkpoint.roots}
            checkpointRestored={checkpoint.restored}
            firstReadPending={checkpoint.firstReadPending}
            onViewport={onViewport}
            scrollMemoryKey={scopeKey}
            onOpenThread={handleOpenThread}
          />
        </Activity>

        {showComposer && (
          <>
            {!passive && (
              <NoticeSlot
                place="composer"
                insetBlockEnd={`calc(${footerInset} + ${config.space.S300})`}
              />
            )}
            <AllThreadsComposer
              scope={scope}
              draftKey={draftKey}
              hasDraft={hasDraft}
              roomsById={roomsById}
              activeRoomIds={activeRoomIds}
              agentFilter={effectiveFilterState.agent}
              matchedRoomIds={matchedRoomIds}
              roomLatestActivityTs={roomLatestActivityTs}
              metaVersion={metaVersion}
              fileDropContainerRef={pageRef}
              onThreadCreated={handleThreadCreated}
            />
          </>
        )}
      </div>
    </Page>
  );
}
