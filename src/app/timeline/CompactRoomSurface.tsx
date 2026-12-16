import { useCallback, useRef } from 'react';
import { Box } from 'folds';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import {
  createDefaultRoomThreadFilterState,
  createDefaultThreadFilterState,
  hasChosenThreadFilters,
} from '../event-store/threads/roomThreadOverviewModel';
import { usePanePaused } from '../lib/hooks/usePaneCollapsed';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import type { ScrollAnchorMemory } from '../ui/scrollAnchorMemory';
import { CompactRoomView } from '../threads/overview/CompactRoomView';
import { takeCompactFocusRequest } from '../threads/overview/compactFocusRequest';
import { useCompactHistoryAtEnd } from '../threads/overview/useCompactHistoryAtEnd';
import { liveSilentRunFold } from './membershipFolds';
import type { RoomTimelineProps } from './RoomTimeline';
import type { RoomSurfaceState } from './RoomSurface';
import { SilentRunLiveCard } from './SilentRunLiveCard';
import { useRoomRunningSilentRuns } from './silentRunPresentation';

const COMPACT_FILTER_DEFAULTS = createDefaultRoomThreadFilterState('compact');
const NOOP = () => undefined;

function CompactRoomLiveRuns({ room, events }: { room: Room; events: readonly MatrixEvent[] }) {
  return useRoomRunningSilentRuns(room, events).map((run) => (
    <SilentRunLiveCard key={run.id} fold={liveSilentRunFold(run, room)} />
  ));
}

export function CompactRoomSurface({
  props,
  state,
}: {
  props: RoomTimelineProps;
  state: RoomSurfaceState;
}) {
  const { room, eventId, focusEventInRoom, threadFilterState } = props;
  const events = state.renderableEvents;
  const { resolved, statusMode, sortBy, sortDirection } = threadFilterState;
  const {
    threadIndex,
    env: { navigateRoomThread },
  } = state;
  const onThreadClick = useCallback(
    (rootId: string) => navigateRoomThread(room.roomId, rootId),
    [navigateRoomThread, room.roomId]
  );
  const paused = usePanePaused();
  const fallbackScrollStateRef = useRef<ScrollAnchorMemory>(new Map());
  const compactRoomScrollStateRef = props.compactRoomScrollStateRef ?? fallbackScrollStateRef;
  const compactHostRef = state.defaultFindPaneRef;
  useCompactHistoryAtEnd({
    enabled: !paused && !eventId,
    roomId: room.roomId,
    hostRef: compactHostRef,
    canPaginateBack: threadIndex.standaloneRoots.hasMore,
    paginateBack: threadIndex.standaloneRoots.loadMore,
  });
  // RoomView omits the history entry key for the Back slide's explicit preview target.
  const preview = props.uncommittedBackPeek && props.entryKey === undefined;
  const focusRequest =
    eventId && focusEventInRoom && (!paused || preview)
      ? {
          eventId,
          entryKey: props.entryKey,
          pushed: props.entryPushed,
          returned: props.entryReturned,
          preview,
        }
      : undefined;
  if (focusRequest) {
    takeCompactFocusRequest(compactRoomScrollStateRef.current, room.roomId, focusRequest);
  }
  return (
    <Box ref={compactHostRef} tabIndex={-1} grow="Yes" direction="Column" style={state.roomStyle}>
      {state.filterBar}
      <CompactRoomView
        findListRef={state.findListRef}
        leadingContent={
          events.some((event) => event.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE) && (
            <CompactRoomLiveRuns room={room} events={events} />
          )
        }
        room={room}
        threadRootIds={threadIndex.compactOverviewOrdering.displayOrderedIds}
        threadRecordMap={threadIndex.compactThreadRecordMap}
        onThreadClick={onThreadClick}
        compactRoomScrollStateRef={compactRoomScrollStateRef}
        focusRequest={focusRequest}
        indexPending={
          (eventId ? state.clientCatchingUp : state.hydrating) ||
          threadIndex.threadListLoading ||
          threadIndex.standaloneRoots.loading
        }
        focusScope={threadIndex.threadSortControlSignature}
        filterScopeKey={threadIndex.threadSortControlSignature}
        effectiveFilterState={threadIndex.effectiveThreadFilterState}
        ignoredFilter={threadIndex.effectiveThreadFilterState.ignored}
        countsSettled={threadIndex.threadListSettled && threadIndex.standaloneRoots.settled}
        listTimeBandsEnabled={sortBy === 'lastReply' && sortDirection === 'desc'}
        filterBarShown={state.filterBarShown}
        staleCleanup={state.staleCleanup}
        scopeStaleCleanup={hasChosenThreadFilters(threadFilterState, COMPACT_FILTER_DEFAULTS)}
        sectionsNow={state.threadSectionsShown ? threadIndex.snoozeNow : undefined}
        columnsMode={state.threadColumnsShown}
        expandDone={resolved === 'include' && statusMode !== 'or'}
        emptyState={{
          filterState: threadFilterState,
          now: threadIndex.snoozeNow,
          ignoredCount: threadIndex.ignoredCount,
          canCompose: state.trusted.canCompose,
          onReset: props.onReset ?? NOOP,
          // Show all is an explicit override, while Reset restores Compact's exclusions.
          onShowAll: () =>
            props.onUpdateFilters?.(() => ({
              ...createDefaultThreadFilterState(),
              ignored: 'any',
            })),
          onToggleForMe: props.onToggleForMe,
          onShowSnoozed: props.onShowSnoozed ?? props.onReset ?? NOOP,
          onShowIgnored: props.onShowIgnored,
        }}
      />
    </Box>
  );
}
