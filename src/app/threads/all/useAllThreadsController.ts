import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { measureDeepTracePhase } from '../../diagnostics/deepTrace';
import {
  applyFrozenThreadOrder,
  createDefaultThreadFilterState,
  createThreadSortControlSignature,
  resetThreadFilterState,
  showsFilteredEmptyState,
  type ThreadFilterState,
  type ThreadSortFreezeState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import type { ThreadWorkflowBucket } from '../../event-store/threads/threadWorkflow';
import { usePinnedEventIdsByRoom } from '../../event-store/threads/useThreadPinning';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { useIgnoredUsers } from '../../matrix/hooks/useIgnoredUsers';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getRoomThreadMode } from '../../matrix/protocol/roomThreadMode';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { chatRoomParentsAtom, roomToParentsAtom } from '../../matrix/state/roomToParents';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { settingsAtom } from '../../preferences/settings';
import { useSetting } from '../../preferences/useSetting';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from '../../threads/cross-room/crossRoomThreadIndex';
import { getThreadSignalsReader } from '../../threads/cross-room/threadSignalsReader';
import { getCompactRoomSectionsAtom } from '../../threads/overview/compactRoomSections';
import { useCompactColumnsAvailable } from '../../threads/overview/useCompactColumnsAvailable';
import { roomThreadFilterAtomFamily } from '../../threads/overview/roomThreadFilterState';
import { useThreadSortFreezeController } from '../../threads/overview/threadSortFreezeController';
import { useSnoozeNow } from '../../threads/tags/useSnoozeNow';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { AllThreadsEmptyKey } from './AllThreadsList';
import { filterAndSortMultiRoomThreads, pruneSpaceRoomSelection } from './allThreadsModel';
import { buildSpaceRoomFilterGroups } from './spaceRoomGroups';
import { getAllThreadsScopeKey, type AllThreadsScope } from './roomCatalog';
import { mergeMultiRoomThreadEntries } from './standaloneThreadEntries';
import { useAllThreadsRooms } from './useAllThreadsRooms';
import { useDebouncedThreadSearch } from './useDebouncedThreadSearch';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const EMPTY_PINNED_KEYS: readonly string[] = [];
const spaceThreadsScrollMemories = new WeakMap<MatrixClient, ScrollAnchorMemory>();
const getSpaceThreadsScrollMemory = (mx: MatrixClient): ScrollAnchorMemory => {
  let memory = spaceThreadsScrollMemories.get(mx);
  if (!memory) spaceThreadsScrollMemories.set(mx, (memory = new Map()));
  return memory;
};

export function useAllThreadsController(scope: AllThreadsScope, syncPending = false) {
  const scopeKey = getAllThreadsScopeKey(scope);
  const spaceId = scope.kind === 'space' ? scope.space.roomId : undefined;
  const mx = useMatrixClient();
  const myUserId = mx.getSafeUserId();
  const paused = usePanePaused();
  const ignoredUsers = useIgnoredUsers();
  const ignoredUsersSet = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);
  const { navigateRoom, navigateRoomThread } = useRoomNavigate();
  const pageRef = useRef<HTMLDivElement>(null);

  const {
    conversationRooms,
    roomsById,
    rooms,
    roomIds,
    orderedRoomIds,
    hasMindroomAgents,
    threadListsSettled,
    metaVersion,
    standalone,
  } = useAllThreadsRooms(scope, paused);

  const [threadSortFreezeState, setThreadSortFreezeState] = useState<ThreadSortFreezeState | null>(
    null
  );

  const indexSnapshot = useAtomValue(crossRoomThreadIndexAtom);
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const directRoomIds = useAtomValue(mDirectAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const chatRooms = useAtomValue(chatRoomParentsAtom);
  const [simpleMode] = useSetting(settingsAtom, 'simpleThreadFilters');
  const [storedFilterState, setFilterState] = useAtom(
    useMemo(() => roomThreadFilterAtomFamily(myUserId, scopeKey), [myUserId, scopeKey])
  );
  const defaultFilterState = useMemo(() => createDefaultThreadFilterState(), []);
  const filterState = storedFilterState ?? defaultFilterState;
  const [compactSections, updateCompactSections] = useAtom(
    useMemo(() => getCompactRoomSectionsAtom(myUserId), [myUserId])
  );
  const columnsAvailable = useCompactColumnsAvailable(pageRef);
  const sectionsEnabled = hasMindroomAgents && compactSections.on;
  const pinnedByRoom = usePinnedEventIdsByRoom(mx, conversationRooms, !paused);
  const pinnedKeys = useMemo(() => {
    if (!sectionsEnabled || pinnedByRoom.size === 0) return EMPTY_PINNED_KEYS;
    const keys: string[] = [];
    pinnedByRoom.forEach((ids, roomId) => {
      for (let i = ids.length - 1; i >= 0; i -= 1) {
        keys.push(getCrossRoomThreadIndexKey(roomId, ids[i]!));
      }
    });
    return keys;
  }, [pinnedByRoom, sectionsEnabled]);
  const [quietClock, setQuietClock] = useState(() => ({
    enabled: sectionsEnabled,
    now: Date.now(),
  }));
  if (quietClock.enabled !== sectionsEnabled) {
    setQuietClock({
      enabled: sectionsEnabled,
      now: sectionsEnabled ? Date.now() : quietClock.now,
    });
  }

  const storedSelectedRoomIds = useMemo(
    () => (filterState.rooms?.length ? new Set(filterState.rooms) : undefined),
    [filterState.rooms]
  );
  const effectiveSelectedRoomIds = useMemo(
    () => pruneSpaceRoomSelection(storedSelectedRoomIds, orderedRoomIds),
    [orderedRoomIds, storedSelectedRoomIds]
  );
  const roomFilterGroups = useMemo(
    () =>
      spaceId
        ? buildSpaceRoomFilterGroups({
            mx,
            spaceId,
            roomsById,
            orderedRoomIds,
            joinedRoomIds,
            directs: directRoomIds,
            roomToParents,
            chatRooms,
          })
        : undefined,
    [chatRooms, directRoomIds, joinedRoomIds, mx, orderedRoomIds, roomToParents, roomsById, spaceId]
  );
  const activeRoomIds = useMemo(
    () =>
      effectiveSelectedRoomIds
        ? orderedRoomIds.filter((roomId) => effectiveSelectedRoomIds.has(roomId))
        : orderedRoomIds,
    [effectiveSelectedRoomIds, orderedRoomIds]
  );

  const allEntries = useMemo(
    () =>
      measureDeepTracePhase('spaceThreads.collect', () =>
        mergeMultiRoomThreadEntries(indexSnapshot.entries, standalone, roomIds, ignoredUsersSet)
      ),
    [ignoredUsersSet, indexSnapshot.entries, roomIds, standalone]
  );
  const snoozeNow = useSnoozeNow(
    useMemo(() => allEntries.map((entry) => entry.snoozedUntilTs), [allEntries])
  );
  const quietNow = Math.max(snoozeNow, quietClock.now);

  const result = useMemo(
    () =>
      measureDeepTracePhase('spaceThreads.filterSort', () =>
        filterAndSortMultiRoomThreads({
          entries: allEntries,
          roomsById,
          selectedRoomIds: effectiveSelectedRoomIds,
          filterState,
          simpleMode,
          snoozeNow,
          quietNow,
          hasMindroomAgents,
          groupSections: sectionsEnabled,
          sectionOrder: compactSections.order,
          pinnedKeys,
          signalsOf: sectionsEnabled
            ? (entry) => {
                const room = roomsById.get(entry.roomId)?.room;
                return room
                  ? getThreadSignalsReader(mx).read(room, entry, myUserId, quietNow)
                  : undefined;
              }
            : undefined,
        })
      ),
    [
      allEntries,
      effectiveSelectedRoomIds,
      filterState,
      hasMindroomAgents,
      mx,
      myUserId,
      pinnedKeys,
      quietNow,
      compactSections.order,
      roomsById,
      sectionsEnabled,
      simpleMode,
      snoozeNow,
    ]
  );

  const nextQuietWakeTs = result.nextQuietWakeTs;
  useEffect(() => {
    if (paused || !sectionsEnabled || nextQuietWakeTs === undefined) return undefined;
    const timer = setTimeout(
      () => setQuietClock({ enabled: true, now: Date.now() }),
      Math.max(0, Math.min(nextQuietWakeTs - Date.now(), MAX_TIMEOUT_MS))
    );
    return () => clearTimeout(timer);
  }, [nextQuietWakeTs, paused, quietClock.now, sectionsEnabled]);

  const sortControlSignature = useMemo(
    () =>
      `${createThreadSortControlSignature({
        state: result.effectiveFilterState,
        viewMode: 'compact',
      })}|${activeRoomIds.join(',')}`,
    [activeRoomIds, result.effectiveFilterState]
  );
  const effectiveSortFreezeState =
    hasMindroomAgents && !simpleMode && !sectionsEnabled ? threadSortFreezeState : null;
  useThreadSortFreezeController({
    activeLiveOverviewThreadRootIds: result.orderedKeys,
    setThreadSortFreezeState,
    threadId: undefined,
    threadSortControlSignature: sortControlSignature,
    threadSortFreezeState: effectiveSortFreezeState,
  });
  const displayKeys = useMemo(
    () =>
      effectiveSortFreezeState && effectiveSortFreezeState.controlSignature === sortControlSignature
        ? applyFrozenThreadOrder(effectiveSortFreezeState.orderedRootIds, result.orderedKeys)
        : result.orderedKeys,
    [effectiveSortFreezeState, result.orderedKeys, sortControlSignature]
  );

  const commitFilter = useCallback(
    (mutate: (prev: ThreadFilterState) => ThreadFilterState) =>
      setFilterState((prev) => mutate(prev ?? defaultFilterState)),
    [defaultFilterState, setFilterState]
  );
  const {
    update: updateFilter,
    search,
    clear: clearPendingSearch,
  } = useDebouncedThreadSearch(commitFilter, hasMindroomAgents);
  const resetFilters = () => {
    clearPendingSearch();
    setFilterState(resetThreadFilterState());
  };
  const updateRoomSelection = useCallback(
    (
      mutate: (
        current: ReadonlySet<string> | undefined,
        allRoomIds: readonly string[]
      ) => Set<string> | undefined
    ) =>
      updateFilter((prev) => {
        const current = pruneSpaceRoomSelection(
          prev.rooms?.length ? new Set(prev.rooms) : undefined,
          orderedRoomIds
        );
        const next = mutate(current, orderedRoomIds);
        return { ...prev, rooms: next ? [...next].sort() : undefined };
      }),
    [orderedRoomIds, updateFilter]
  );
  const handleOpenThread = useCallback(
    (roomId: string, threadRootId: string) =>
      navigateRoomThread(roomId, threadRootId, undefined, { returnToOrigin: true }),
    [navigateRoomThread]
  );
  const handleThreadCreated = useCallback(
    (roomId: string, eventId: string) => {
      if (getRoomThreadMode(mx.getRoom(roomId)) === 'room') {
        if (isConfirmedMatrixEventId(eventId)) navigateRoom(roomId, eventId);
        else navigateRoom(roomId);
        return;
      }
      navigateRoomThread(roomId, eventId, undefined, { returnToOrigin: true });
    },
    [mx, navigateRoom, navigateRoomThread]
  );

  const singleBucketTab: ThreadWorkflowBucket | undefined =
    result.effectiveFilterState.tab && result.effectiveFilterState.tab !== 'all'
      ? result.effectiveFilterState.tab
      : undefined;
  const columnsOffered = hasMindroomAgents && columnsAvailable && !singleBucketTab;
  const columnsEnabled = sectionsEnabled && columnsOffered && compactSections.columns;
  const isSettled =
    !syncPending &&
    indexSnapshot.bootstrapped &&
    threadListsSettled &&
    orderedRoomIds.every((id) => standalone.has(id));
  const showLoading = !isSettled && result.scopedTotalCount === 0;
  const overviewShowsFilteredEmpty = showsFilteredEmptyState(
    displayKeys.length,
    result.scopedTotalCount,
    result.effectiveFilterState
  );
  const emptyKey: AllThreadsEmptyKey | undefined = showLoading
    ? undefined
    : conversationRooms.length === 0
      ? 'no-rooms'
      : allEntries.length === 0
        ? 'no-threads'
        : displayKeys.length === 0 && !overviewShowsFilteredEmpty
          ? 'no-matching'
          : undefined;

  return {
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
    unfilteredThreadCount: allEntries.length,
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
    scrollMemory: getSpaceThreadsScrollMemory(mx),
  };
}
