import { useCompactHistoryAtEnd } from '../overview/useCompactHistoryAtEnd';
import { useThreadListFind } from '../overview/useThreadListFind';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Text, config } from 'folds';
import { useLocation } from 'react-router-dom';
import { historyPageOf, isSpaceThreadsPage } from '../../routes/historyStack';
import { getSpaceThreadsSearchParams } from '../../routes/pathSearchParam';
import {
  getPendingThreadOriginFromHistoryState,
  getRoomThreadExitTargetFromHistoryState,
} from '../../routes/roomNavigateState';
import { addTagFilter, removeTagFilter } from '../../event-store/threads/roomThreadOverviewModel';
import type { ScopeRuleId, ScopeRuleMode } from '../../event-store/threads/threadFilterScope';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
import { usePanePaused, usePassivePeek } from '../../lib/hooks/usePaneCollapsed';
import { FilterBarSlot, overviewInsetStyle } from '../../ui/FilterBarSlot';
import { NoticeSlot } from '../../ui/noticeSlots';
import { Page } from '../../ui/page/Page';
import { RoomThreadOverview } from '../overview/RoomThreadOverview';
import type { CompactThreadLayout } from '../overview/compactRoomSections';
import {
  isNeedsYouEmptyFiltered,
  type CompactThreadSectionId,
} from '../overview/compactThreadSections';
import { useCompactColumnsAvailable } from '../overview/useCompactColumnsAvailable';
import { AllThreadsComposer } from './AllThreadsComposer';
import { AllThreadsHeader } from './AllThreadsHeader';
import { AllThreadsList } from './AllThreadsList';
import { ScopeRoomFilter } from './ScopeRoomFilter';
import {
  getScopeRuleLabel,
  SCOPE_GROUP_LABELS,
  toggleScopeRule,
  type RoomScopeGroups,
} from './roomScopeGroups';
import type { AllThreadsScope } from './roomCatalog';
import { useAllThreadsController } from './useAllThreadsController';
import * as overviewCss from '../overview/RoomThreadOverview.css';
import * as css from './SpaceThreads.css';

type Controller = ReturnType<typeof useAllThreadsController>;

const makeScopeLabel = (options: RoomScopeGroups['options'], t: TFunction) => (id: ScopeRuleId) =>
  getScopeRuleLabel(id, options, (group) => t(SCOPE_GROUP_LABELS[group]));

function makeToolbarActions(
  updateFilter: Controller['updateFilter'],
  applyView: Controller['applyView'],
  updateCompactSections: Controller['updateCompactSections'],
  setThreadSortFreezeState: Controller['setThreadSortFreezeState']
) {
  return {
    onToggleScope: (id: ScopeRuleId, mode: ScopeRuleMode) =>
      updateFilter((prev) => ({ ...prev, scope: toggleScopeRule(prev.scope, mode, id) })),
    // Natural timeline order is room-only.
    onApplyView: (state: Parameters<Controller['applyView']>[0]) =>
      applyView(state.sortBy === 'natural' ? { ...state, sortBy: 'lastReply' } : state),
    onTogglePerson: (userId: string) =>
      updateFilter((prev) => ({ ...prev, people: toggleThreadPerson(prev.people, userId) })),
    onSortDirectionChange: () => {
      setThreadSortFreezeState(null);
      updateFilter((prev) => ({
        ...prev,
        sortBy: 'lastReply',
        sortDirection: prev.sortDirection === 'desc' ? 'asc' : 'desc',
      }));
    },
    onToggleForMe: () => updateFilter((prev) => ({ ...prev, forMe: !prev.forMe })),
    onAddTag: (tag: string) => updateFilter((prev) => addTagFilter(prev, tag)),
    onRemoveTag: (tag: string) => updateFilter((prev) => removeTagFilter(prev, tag)),
    onSelectLayout: (layout: CompactThreadLayout) =>
      updateCompactSections({ type: 'SET_LAYOUT', layout }),
    onShowIgnored: () => updateFilter((prev) => ({ ...prev, ignored: 'any' })),
    onToggleSectionFold: (id: CompactThreadSectionId) =>
      updateCompactSections({ type: 'TOGGLE_FOLD', id }),
    onReorderSections: (order: CompactThreadSectionId[]) =>
      updateCompactSections({ type: 'REORDER_SECTIONS', order }),
  };
}

const makeSortFreezeToggle =
  (
    setFreeze: Controller['setThreadSortFreezeState'],
    controlSignature: string,
    orderedRootIds: string[]
  ) =>
  () =>
    setFreeze((current) => (current ? null : { controlSignature, orderedRootIds }));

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
    countPending,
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
    scrollMemory,
    checkpoint,
  } = useAllThreadsController(scope, needsYouOutside);
  const pageRef = useRef<HTMLDivElement>(null);
  useCompactHistoryAtEnd({
    enabled: scope.kind === 'space' && !paused && !outsideView,
    roomId: scopeKey,
    hostRef: pageRef,
    canPaginateBack: checkpoint.hasMore,
    paginateBack: checkpoint.loadMore,
  });
  const [barHeight, setBarHeight] = useState<number>();
  const showOverview = !outsideView && (rooms.length > 0 || scopeActive);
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
  const labelOf = makeScopeLabel(scopeGroups.options, t);
  const actions = makeToolbarActions(
    updateFilter,
    applyView,
    updateCompactSections,
    setThreadSortFreezeState
  );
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
              onToggle={actions.onToggleScope}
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

      <div
        key={scopeKey}
        className={css.ThreadPage}
        style={showOverview && barHeight !== undefined ? overviewInsetStyle(barHeight) : undefined}
      >
        {showOverview && (
          <FilterBarSlot onHeight={setBarHeight}>
            <RoomThreadOverview
              crossRoomDsl
              view="space"
              roomsFacet={roomsFacet}
              savedViewsControls={{
                onApplyView: actions.onApplyView,
                getCurrentViewState,
              }}
              peopleFacet={{
                rooms: memberLookupRooms,
                onShown: hydratePeopleRooms,
                membersVersion: loadedMembersVersion,
                entries: result.entryByKey,
                countPending,
                selected: effectiveFilterState.people,
                onToggle: actions.onTogglePerson,
              }}
              hasMindroomAgents={hasMindroomAgents}
              threadCount={displayKeys.length}
              countPending={countPending}
              totalThreadCount={result.scopedTotalCount}
              statusCounts={result.statusCounts}
              ignoredCount={result.ignoredCount}
              hideEmptyState={hideEmptyState}
              tagCounts={result.tagCounts}
              state={result.effectiveFilterState}
              availableTags={Object.keys(result.tagCounts)}
              isThreadSortFrozen={Boolean(effectiveSortFreezeState)}
              onSortDirectionChange={actions.onSortDirectionChange}
              onToggleThreadSortFreeze={makeSortFreezeToggle(
                setThreadSortFreezeState,
                sortControlSignature,
                result.orderedKeys
              )}
              onToggleForMe={actions.onToggleForMe}
              showAgentsOnlyToggle={hasMindroomAgents}
              onReset={resetFilters}
              onAddTag={actions.onAddTag}
              onRemoveTag={actions.onRemoveTag}
              onUpdateFilters={updateFilter}
              onSearchQueryChange={search}
              searchRef={find.searchRef}
              onSearchSubmit={find.submitSearch}
              onSearchToggleCollapse={find.concealSearch}
              onSearchEscape={find.escapeSearch}
              searchResetKey={searchResetKey}
              layout={layout}
              showColumns={columnsOffered}
              onSelectLayout={hasMindroomAgents ? actions.onSelectLayout : undefined}
            />
            {/* Keep the reset below the controls, within the measured inset. */}
            {allIgnored && (
              <div className={overviewCss.EmptyState} data-space-threads-empty="all-ignored">
                <Text size="T200">{t('allThreads.allIgnored')}</Text>
                <button
                  type="button"
                  className={overviewCss.ResetLink}
                  onClick={actions.onShowIgnored}
                >
                  <Text size="T200">{t('threadFilters.showIgnored')}</Text>
                </button>
              </div>
            )}
          </FilterBarSlot>
        )}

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
          onToggleSectionFold={actions.onToggleSectionFold}
          onReorderSections={actions.onReorderSections}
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
          onViewport={checkpoint.onViewport}
          scrollMemoryKey={scopeKey}
          onOpenThread={handleOpenThread}
        />

        {!outsideView && (rooms.length > 0 || scopeActive || hasDraft) && (
          <>
            {!passive && (
              <div className={css.ComposerNoticeAnchor}>
                <NoticeSlot place="composer" insetBlockEnd={config.space.S300} />
              </div>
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
