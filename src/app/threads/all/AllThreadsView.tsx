import type { ReactNode } from 'react';
import {
  addTagFilter,
  removeTagFilter,
  selectThreadWorkflowTab,
} from '../../event-store/threads/roomThreadOverviewModel';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
import { Page } from '../../ui/page/Page';
import { RoomThreadOverview } from '../overview/RoomThreadOverview';
import { ThreadPeopleFilter } from '../overview/ThreadPeopleFilter';
import { AllThreadsComposer } from './AllThreadsComposer';
import { AllThreadsHeader } from './AllThreadsHeader';
import { AllThreadsList } from './AllThreadsList';
import { SpaceRoomFilter } from './SpaceRoomFilter';
import { toggleSpaceRoomGroupSelection, toggleSpaceRoomSelection } from './allThreadsModel';
import type { AllThreadsScope } from './roomCatalog';
import { useAllThreadsController } from './useAllThreadsController';
import { useVisibleThreadMembers } from './useVisibleThreadMembers';
import * as css from './SpaceThreads.css';

type ViewProps = { scope: AllThreadsScope; onboardingSlot?: ReactNode };

export function AllThreadsView(props: ViewProps) {
  const controller = useAllThreadsController(props.scope);
  return <AllThreadsContent {...props} controller={controller} />;
}

export function AllThreadsContent({
  scope,
  onboardingSlot,
  controller,
  showRoomControls = true,
}: ViewProps & {
  showRoomControls?: boolean;
  controller: ReturnType<typeof useAllThreadsController>;
}) {
  const {
    mx,
    pageRef,
    paused,
    scopeKey,
    rooms,
    roomsById,
    roomFilterGroups,
    hasMindroomAgents,
    effectiveSelectedRoomIds,
    result,
    activeRoomIds,
    displayKeys,
    compactSections,
    pinnedByRoom,
    sectionsEnabled,
    columnsEnabled,
    columnsOffered,
    singleBucketTab,
    snoozeNow,
    metaVersion,
    isSettled,
    showLoading,
    emptyKey,
    effectiveSortFreezeState,
    sortControlSignature,
    setThreadSortFreezeState,
    updateFilter,
    updateRoomSelection,
    updateCompactSections,
    resetFilters,
    search,
    handleOpenThread,
    handleThreadCreated,
    scrollMemory,
  } = controller;
  const { memberLookupRooms, hydratePeopleRooms, loadedMembersVersion, onRoomMounted } =
    useVisibleThreadMembers({ mx, rooms, activeRoomIds, paused });
  return (
    <Page ref={pageRef} data-space-threads-page={scope.kind === 'space' ? scopeKey : undefined}>
      <AllThreadsHeader
        scope={scope}
        activeRoomCount={showRoomControls ? activeRoomIds.length : undefined}
        totalRoomCount={showRoomControls ? rooms.length : undefined}
        showSpaceSwitcher
      />

      <div className={css.PageBody}>
        {onboardingSlot}
        {showRoomControls && rooms.length > 0 && (
          <div className={css.OverviewSlot}>
            <RoomThreadOverview
              roomsFilter={
                <SpaceRoomFilter
                  rooms={rooms}
                  roomCounts={result.roomCounts}
                  selectedRoomIds={effectiveSelectedRoomIds}
                  groups={roomFilterGroups}
                  onSelectAll={() => updateFilter((prev) => ({ ...prev, rooms: undefined }))}
                  onToggleRoom={(id) =>
                    updateRoomSelection((current, allRoomIds) =>
                      toggleSpaceRoomSelection(current, id, allRoomIds)
                    )
                  }
                  onToggleRoomGroup={(groupRoomIds) =>
                    updateRoomSelection((current, allRoomIds) =>
                      toggleSpaceRoomGroupSelection(current, groupRoomIds, allRoomIds)
                    )
                  }
                />
              }
              peopleFilter={
                <ThreadPeopleFilter
                  rooms={memberLookupRooms}
                  onShown={hydratePeopleRooms}
                  membersVersion={loadedMembersVersion}
                  records={result.scopedRecords}
                  selected={result.effectiveFilterState.people}
                  onToggle={(userId) =>
                    updateFilter((prev) => ({
                      ...prev,
                      people: toggleThreadPerson(prev.people, userId),
                    }))
                  }
                  onClear={() => updateFilter((prev) => ({ ...prev, people: undefined }))}
                />
              }
              roomId={scopeKey}
              hasMindroomAgents={hasMindroomAgents}
              threadCount={displayKeys.length}
              totalThreadCount={result.scopedTotalCount}
              statusCounts={result.statusCounts}
              bucketCounts={result.bucketCounts}
              countsSettled={isSettled}
              onSelectTab={(tab) => updateFilter((prev) => selectThreadWorkflowTab(prev, tab))}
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
              onToggleUnresolvedOnly={() =>
                updateFilter((prev) => ({
                  ...prev,
                  resolved: prev.resolved === 'exclude' ? 'any' : 'exclude',
                }))
              }
              onToggleForMe={() => updateFilter((prev) => ({ ...prev, forMe: !prev.forMe }))}
              onReset={resetFilters}
              onAddTag={(tag) => updateFilter((prev) => addTagFilter(prev, tag))}
              onRemoveTag={(tag) => updateFilter((prev) => removeTagFilter(prev, tag))}
              onClearTags={() => updateFilter((prev) => ({ ...prev, tags: new Map() }))}
              onSearchQueryChange={search}
              threadSections={sectionsEnabled}
              onToggleThreadSections={
                hasMindroomAgents
                  ? () =>
                      updateCompactSections({
                        type: 'SET_ON',
                        on: columnsEnabled ? true : !compactSections.on,
                      })
                  : undefined
              }
              threadColumns={columnsEnabled}
              onToggleThreadColumns={
                columnsOffered
                  ? () =>
                      updateCompactSections({
                        type: 'SET_COLUMNS',
                        columns: !compactSections.columns,
                      })
                  : undefined
              }
            />
          </div>
        )}

        <AllThreadsList
          entryKeys={displayKeys}
          entryByKey={result.entryByKey}
          sections={sectionsEnabled ? result.sections : undefined}
          foldedSections={compactSections.folded}
          sectionOrder={compactSections.order}
          columns={columnsEnabled}
          singleBucketTab={singleBucketTab}
          onToggleSectionFold={(id) => updateCompactSections({ type: 'TOGGLE_FOLD', id })}
          onReorderSections={(order) => updateCompactSections({ type: 'REORDER_SECTIONS', order })}
          roomsById={roomsById}
          pinnedByRoom={pinnedByRoom}
          showRoomBadge={scope.kind === 'all' || activeRoomIds.length > 1}
          snoozeNow={snoozeNow}
          metaVersion={metaVersion}
          loadedMembersVersion={loadedMembersVersion}
          onRoomMounted={onRoomMounted}
          appWide={scope.kind === 'all'}
          showLoading={showLoading}
          emptyKey={emptyKey}
          scrollMemory={scrollMemory}
          scrollMemoryKey={scopeKey}
          indexPending={!isSettled}
          onOpenThread={handleOpenThread}
        />

        {showRoomControls && rooms.length > 0 && (
          <AllThreadsComposer
            scope={scope}
            rooms={rooms}
            roomsById={roomsById}
            activeRoomIds={activeRoomIds}
            fileDropContainerRef={pageRef}
            onThreadCreated={handleThreadCreated}
          />
        )}
      </div>
    </Page>
  );
}
