import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useAtom, useAtomValue } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { getSpaceThreadsDraftKey, spaceThreadsHasDraftAtom } from '../../composer/roomInputDrafts';
import { measureDeepTracePhase } from '../../diagnostics/deepTrace';
import {
  applyFrozenThreadOrder,
  createDefaultThreadFilterState,
  createThreadSortControlSignature,
  effectiveIgnoredFilter,
  hasActiveThreadFilters,
  needsEncryptedThreadEvidence,
  showsFilteredEmptyState,
  type ThreadFilterState,
  type ThreadSortFreezeState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import { hasThreadScopeRules } from '../../event-store/threads/threadFilterScope';
import { isThreadIgnoredIn } from '../../event-store/threads/threadIgnoreLookup';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { isRestingLater } from '../../event-store/threads/threadWorkflow';
import {
  collectWorkflowWakeTimes,
  overlayCrossRoomTriggers,
} from '../../event-store/threads/threadWorkflowOverlay';
import { useAllRoomTriggers } from '../../triggers/useClientTriggers';
import { usePinnedEventIdsByRoom } from '../../event-store/threads/useThreadPinning';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { useIgnoredUsers } from '../../matrix/hooks/useIgnoredUsers';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getRoomThreadMode } from '../../matrix/protocol/roomThreadMode';
import { useOrderedSidebarSpaces } from '../../navigation/sidebarSpaces';
import type { ThreadListOrder } from '../../navigation/threadListOrder';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { effectiveIgnoredThreadsAtom } from '../../preferences/roamingIgnoredThreads';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from '../../threads/cross-room/crossRoomThreadIndex';
import {
  getThreadSignalChangeReader,
  getThreadSignalsReader,
} from '../../threads/cross-room/threadSignalsReader';
import { effectiveCompactThreadLayout } from '../overview/compactRoomSections';
import { useCompactSectionControls } from '../overview/useCompactSectionControls';
import { roomThreadFilterAtomFamily } from '../../threads/overview/roomThreadFilterState';
import { useDebouncedThreadSearch } from '../../threads/overview/useDebouncedThreadSearch';
import { useQuietClock, useQuietClockDeadline } from '../../threads/overview/useQuietClock';
import { useThreadTimeNow } from '../../threads/overview/useThreadTimeNow';
import { useThreadSortFreezeController } from '../../threads/overview/threadSortFreezeController';
import { useSnoozeNow } from '../../threads/tags/useSnoozeNow';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { AllThreadsEmptyKey } from './AllThreadsList';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
import { buildRoomScopeGroups, resolveScopeRoomIds } from './roomScopeGroups';
import { ALL_THREADS_SCOPE, getAllThreadsScopeKey, type AllThreadsScope } from './roomCatalog';
import { mergeMultiRoomThreadEntries } from './standaloneThreadEntries';
import { useAllThreadsRooms } from './useAllThreadsRooms';
import { collectSectionHighlights, useSectionHighlightUpdates } from './useSectionHighlights';
import { useVisibleThreadMembers } from './useVisibleThreadMembers';
import { useAllThreadsCheckpoint } from './useAllThreadsCheckpoint';
import {
  IOS_DEFAULT_THREAD_DAYS,
  IOS_SDK_THREAD_DAYS,
  useJoinedRoomThreadLists,
} from '../page/useJoinedRoomThreadLists';
import { isNativeIOS } from '../../native/nativeSso';
import { useRoomSignalsVersion } from '../cross-room/useWaitingSignals';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { useLiveThreadWorkflow } from '../page/useLiveThreadWorkflow';

const EMPTY_PINNED_KEYS: readonly string[] = [];
const NO_OUTSIDE_THREADS: ReturnType<typeof useLiveThreadWorkflow>['outsideNeedsYou'] = [];
// Remember visits for the life of the SDK Space, without retaining thread lists.
const visitedSpaces = new WeakSet<Room>();
export type AllThreadsSessionMemory = {
  scrollMemory: ScrollAnchorMemory;
  // Keep measured overlay heights for just the most recent scope.
  insets?: { scopeKey: string; toolbar?: number; footer?: number };
};

const sessionMemories = new WeakMap<MatrixClient, AllThreadsSessionMemory>();
const getSessionMemory = (mx: MatrixClient): AllThreadsSessionMemory => {
  let memory = sessionMemories.get(mx);
  if (!memory) sessionMemories.set(mx, (memory = { scrollMemory: new Map() }));
  return memory;
};

export function useAllThreadsController(
  scope: AllThreadsScope,
  needsYouOutside?: string,
  columnsAvailable = false
) {
  const outsideView = needsYouOutside !== undefined;
  const scopeKey = getAllThreadsScopeKey(scope);
  const global = !outsideView && scope.kind === 'all';
  const space = !outsideView && scope.kind === 'space' ? scope.space : undefined;
  const spaceId = space?.roomId;
  const mx = useMatrixClient();
  const myUserId = mx.getSafeUserId();
  const sessionMemory = getSessionMemory(mx);
  const { scrollMemory } = sessionMemory;
  const draftKey = getSpaceThreadsDraftKey(myUserId, scopeKey);
  const hasDraft = useAtomValue(useMemo(() => spaceThreadsHasDraftAtom(draftKey), [draftKey]));
  const paused = usePanePaused();
  const ignoredUsers = useIgnoredUsers();
  const ignoredUsersSet = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);
  const { navigateRoom, navigateRoomThread } = useRoomNavigate();

  const {
    conversationRooms,
    roomsById,
    rooms,
    roomById,
    orderedRoomIds,
    visibleIds,
    parents,
    hasMindroomAgents,
    metaVersion,
    checkpointVersion,
    standalone,
    standalonesReady,
  } = useAllThreadsRooms(outsideView ? ALL_THREADS_SCOPE : scope, paused, {
    indexOnly: outsideView,
  });
  const { outsideNeedsYou: outsideThreads } = useLiveThreadWorkflow(needsYouOutside, {
    enabled: outsideView,
    watch: !paused,
  });
  // Space graph updates can repartition the disabled workflow's empty result.
  const outsideNeedsYou = outsideView ? outsideThreads : NO_OUTSIDE_THREADS;

  const [threadSortFreezeState, setThreadSortFreezeState] = useState<ThreadSortFreezeState | null>(
    null
  );

  const indexSnapshot = useAtomValue(crossRoomThreadIndexAtom);
  const ignoredThreads = useAtomValue(effectiveIgnoredThreadsAtom);
  const { orderedSpaceIds } = useOrderedSidebarSpaces();
  const [storedFilterState, setFilterState] = useAtom(
    useMemo(() => roomThreadFilterAtomFamily(myUserId, scopeKey), [myUserId, scopeKey])
  );
  const nativeIOS = isNativeIOS();
  const defaultFilterState = useMemo(
    () => ({
      ...createDefaultThreadFilterState(),
      ...(nativeIOS && !outsideView
        ? { time: { kind: 'within' as const, days: IOS_DEFAULT_THREAD_DAYS } }
        : {}),
    }),
    [nativeIOS, outsideView]
  );
  const resolveFilterState = useCallback(
    (stored: ThreadFilterState | null) => {
      if (!stored) return defaultFilterState;
      return defaultFilterState.time && !Object.hasOwn(stored, 'time')
        ? { ...stored, time: defaultFilterState.time }
        : stored;
    },
    [defaultFilterState]
  );
  const filterState = useMemo(
    () => (outsideView ? defaultFilterState : resolveFilterState(storedFilterState)),
    [outsideView, defaultFilterState, resolveFilterState, storedFilterState]
  );
  const { layout, laterSort, sectionControls, onSelectLayout } = useCompactSectionControls(
    myUserId,
    (choice) =>
      effectiveCompactThreadLayout(choice, !outsideView && hasMindroomAgents, columnsAvailable)
  );
  const sectionsEnabled = layout !== 'list';
  const outsidePinRoomIds = useMemo(
    () => [...new Set(outsideNeedsYou.map(({ roomId }) => roomId))].sort().join('\0'),
    [outsideNeedsYou]
  );
  const outsidePinRooms = useMemo(
    () =>
      outsidePinRoomIds ? outsidePinRoomIds.split('\0').flatMap((id) => mx.getRoom(id) ?? []) : [],
    [mx, outsidePinRoomIds]
  );
  const pinnedByRoom = usePinnedEventIdsByRoom(
    mx,
    outsideView ? outsidePinRooms : conversationRooms,
    !paused
  );
  const pinnedKeys = useMemo(() => {
    if (pinnedByRoom.size === 0) return EMPTY_PINNED_KEYS;
    const keys: string[] = [];
    pinnedByRoom.forEach((ids, roomId) => {
      for (let i = ids.length - 1; i >= 0; i -= 1) {
        keys.push(getCrossRoomThreadIndexKey(roomId, ids[i]!));
      }
    });
    return keys;
  }, [pinnedByRoom]);
  const groupSections = useMemo(
    () =>
      sectionsEnabled
        ? { laterSort, sectionOrder: sectionControls.sectionOrder, pinnedKeys }
        : undefined,
    [sectionsEnabled, laterSort, sectionControls.sectionOrder, pinnedKeys]
  );
  const quietClock = useQuietClock(sectionsEnabled);

  const scopeGroups = useMemo(
    () =>
      buildRoomScopeGroups({
        mx,
        spaceId,
        orderedSpaceIds,
        visibleRoomIds: visibleIds,
        parents,
        rooms,
      }),
    [mx, parents, orderedSpaceIds, rooms, spaceId, visibleIds]
  );
  const allowedRoomIds = useMemo(
    () => resolveScopeRoomIds(filterState.scope, orderedRoomIds, scopeGroups.roomIdsByRule),
    [filterState.scope, orderedRoomIds, scopeGroups.roomIdsByRule]
  );
  const activeRoomIds = useMemo(() => [...allowedRoomIds], [allowedRoomIds]);
  const waitingFilter = isRestrictedTriState(filterState.waiting);
  const hasFreeText = !!filterState.freeText.trim();
  const hydrateForSearch =
    hasFreeText || !!filterState.fromTerms?.some(({ value }) => value.toLowerCase() !== 'me');
  const threadMembers = useVisibleThreadMembers({
    mx,
    rooms,
    activeRoomIds,
    paused,
    hydrateForSearch,
    // Outside work uses the global catalog but has no People picker. Only cards hydrate there.
    hydrateForPeople: !outsideView,
  });
  // Ordinary card hydration must not redo filter/sort work. `from:` can resolve new names.
  const searchMemberVersion = hydrateForSearch ? threadMembers.loadedMembersVersion : 0;
  const searchMetaVersion = hydrateForSearch ? metaVersion : 0;

  const liveEntries = useMemo(
    () =>
      outsideView
        ? outsideNeedsYou
        : measureDeepTracePhase('spaceThreads.collect', () =>
            mergeMultiRoomThreadEntries(indexSnapshot.entries, standalone, roomById)
          ),
    [indexSnapshot.entries, outsideNeedsYou, outsideView, roomById, standalone]
  );
  const withinDays = nativeIOS
    ? filterState.time?.kind === 'within'
      ? filterState.time.days
      : null
    : undefined;
  // Room scope and iOS recent ranges can filter live cards without the catalogue.
  // Other cold filters and sort orders may depend on history or encrypted evidence not loaded yet.
  const showLiveWhileRestoring =
    !!space &&
    (visitedSpaces.has(space) ||
      (filterState.sortBy === 'lastReply' &&
        filterState.sortDirection === 'desc' &&
        !hasActiveThreadFilters({
          ...filterState,
          scope: {},
          time: typeof withinDays === 'number' ? undefined : filterState.time,
        })));
  const checkpoint = useAllThreadsCheckpoint({
    mx,
    roomById,
    live: liveEntries,
    liveSource: global ? { index: indexSnapshot, standalone } : undefined,
    paused,
    global: outsideView ? undefined : global,
    space,
    showLiveWhileRestoring,
    skipSavedThreads: nativeIOS,
    scrollMemory,
    scopeKey,
    roomsVersion: checkpointVersion,
    pinnedByRoom,
    memberVersion: threadMembers.loadedMembersVersion,
    searchRoomIds:
      !outsideView && needsEncryptedThreadEvidence(filterState) ? allowedRoomIds : undefined,
  });
  const threadListsSettled = useJoinedRoomThreadLists(
    true,
    orderedRoomIds,
    !paused && !outsideView,
    global ? 'all-threads' : 'foreground',
    checkpoint.priority,
    checkpoint.onListed,
    checkpoint.refresh,
    checkpoint.olderRestorePending
      ? Math.min(withinDays ?? Infinity, IOS_SDK_THREAD_DAYS)
      : withinDays,
    checkpoint.readOlder
  );
  const mergedEntries = useMemo(
    () =>
      !outsideView && ignoredUsersSet.size
        ? checkpoint.entries.filter(
            (entry) => !entry.rootSenderId || !ignoredUsersSet.has(entry.rootSenderId)
          )
        : checkpoint.entries,
    [checkpoint.entries, ignoredUsersSet, outsideView]
  );
  const triggers = useAllRoomTriggers(!paused && !outsideView);
  const snoozeNow = useSnoozeNow(
    useMemo(() => collectWorkflowWakeTimes(mergedEntries, triggers), [mergedEntries, triggers])
  );
  const allEntries = useMemo(
    () => overlayCrossRoomTriggers(mergedEntries, triggers, snoozeNow),
    [mergedEntries, triggers, snoozeNow]
  );
  const roomLatestActivityTs = useMemo(() => {
    const latest = new Map<string, number>();
    for (const { roomId, lastActivityTs } of allEntries) {
      latest.set(roomId, Math.max(latest.get(roomId) ?? 0, lastActivityTs));
    }
    return latest;
  }, [allEntries]);
  const quietNow = Math.max(snoozeNow, quietClock.now);
  const activity = useMemo(
    () =>
      filterState.time
        ? allEntries
            .filter(({ roomId }) => allowedRoomIds.has(roomId))
            .map(({ lastActivityTs }) => lastActivityTs || undefined)
        : [],
    [allEntries, allowedRoomIds, filterState.time]
  );
  const timeNow = useThreadTimeNow(filterState.time, activity, paused);
  // Without Sections or a Waiting filter, only resting Later threads can move on an answer.
  const signalRoomIds = useMemo(() => {
    if (outsideView) return [];
    if (sectionsEnabled || waitingFilter) return activeRoomIds;
    const ids = new Set<string>();
    for (const { roomId, threadRecord } of allEntries) {
      if (allowedRoomIds.has(roomId) && isRestingLater(threadRecord.status, snoozeNow)) {
        ids.add(roomId);
      }
    }
    return [...ids];
  }, [
    activeRoomIds,
    allEntries,
    allowedRoomIds,
    outsideView,
    sectionsEnabled,
    snoozeNow,
    waitingFilter,
  ]);
  const { version: signalNotification } = useRoomSignalsVersion(mx, signalRoomIds, {
    enabled: !paused && !outsideView,
  });

  const invalidateCheckpoint = checkpoint.refresh;
  // An entry/receipt update can have covered this signal already. Filter against the
  // evidence reconciled by the checkpoint, not the later notification about it.
  // Keep subscriptions stable, but only include rooms with cards in the signature.
  const { signalVersions } = checkpoint;
  const signalVersion = signalVersions && getThreadSignalChangeReader(mx);
  const filterSignalsVersion = signalVersions
    ? signalRoomIds
        .map((id) =>
          roomLatestActivityTs.has(id) ? (signalVersions.get(id) ?? signalVersion?.(id)) : undefined
        )
        .join(',')
    : signalNotification;
  const lastSignalNotification = useRef(signalNotification);
  useEffect(() => {
    if (paused || lastSignalNotification.current === signalNotification) return;
    lastSignalNotification.current = signalNotification;
    if (
      signalRoomIds.some(
        (id) => signalVersions?.has(id) && signalVersions.get(id) !== signalVersion?.(id)
      )
    ) {
      invalidateCheckpoint?.();
    }
  }, [
    invalidateCheckpoint,
    paused,
    signalNotification,
    signalRoomIds,
    signalVersion,
    signalVersions,
  ]);

  const [waitingDeadline, wakeWaiting] = useReducer((n: number) => n + 1, 0);
  const refreshWaitingSignals = useCallback(() => {
    wakeWaiting();
    invalidateCheckpoint?.();
  }, [invalidateCheckpoint]);

  const [highlightVersion, refreshHighlights] = useForceUpdate();
  const highlightSignal = sectionsEnabled && !paused ? highlightVersion : undefined;
  const { result, highlights } = useMemo(() => {
    void searchMemberVersion;
    void searchMetaVersion;
    void [filterSignalsVersion, waitingDeadline];
    const observation = highlightSignal !== undefined ? collectSectionHighlights() : undefined;
    const filterNow = Math.max(timeNow, Date.now());
    const result = measureDeepTracePhase('spaceThreads.filterSort', () =>
      filterAndSortMultiRoomThreads({
        entries: allEntries,
        roomsById,
        allowedRoomIds,
        filterState,
        snoozeNow,
        quietNow,
        filterNow,
        viewerUserId: myUserId,
        userDisplayName: (id) => mx.getUser?.(id)?.displayName,
        hasMindroomAgents,
        groupSections,
        isThreadIgnored: ({ roomId, threadRootId, threadRecord }) =>
          isThreadIgnoredIn(mx, ignoredThreads, roomId, threadRootId, threadRecord),
        signalsOf: (entry, forGrouping) => {
          const room = roomsById.get(entry.roomId)?.room;
          return room
            ? getThreadSignalsReader(mx).read(
                room,
                entry,
                myUserId,
                filterNow,
                checkpoint.roots?.get(entry.key),
                forGrouping ? observation?.read(room, entry.threadRootId) : undefined
              )
            : undefined;
        },
      })
    );
    return { result, highlights: observation?.highlights };
  }, [
    allEntries,
    checkpoint.roots,
    allowedRoomIds,
    filterSignalsVersion,
    filterState,
    groupSections,
    hasMindroomAgents,
    ignoredThreads,
    mx,
    myUserId,
    quietNow,
    roomsById,
    highlightSignal,
    searchMemberVersion,
    searchMetaVersion,
    snoozeNow,
    waitingDeadline,
    timeNow,
  ]);

  useSectionHighlightUpdates(roomById, allowedRoomIds, highlights, refreshHighlights);
  useWorkflowDeadline(
    refreshWaitingSignals,
    paused || outsideView ? undefined : result.nextFilterWakeTs
  );
  useQuietClockDeadline(quietClock, paused ? undefined : result.nextQuietWakeTs);

  const sortControlSignature = useMemo(
    () =>
      `${createThreadSortControlSignature({
        state: result.effectiveFilterState,
        viewMode: 'compact',
      })}|${activeRoomIds.join(',')}`,
    [activeRoomIds, result.effectiveFilterState]
  );
  const effectiveSortFreezeState = !sectionsEnabled && !outsideView ? threadSortFreezeState : null;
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
  // A live-only view is not a completed restore, even if a card was opened from it.
  const { restored } = checkpoint;
  useLayoutEffect(() => {
    if (space && !paused && restored) visitedSpaces.add(space);
  }, [restored, paused, space]);

  const { entryByKey } = result;
  const agentFilter = result.effectiveFilterState.agent;
  const matchedRoomIds = useMemo(() => {
    if (!isRestrictedTriState(agentFilter)) return undefined;
    const ids = new Set<string>();
    for (const key of displayKeys) {
      const entry = entryByKey.get(key);
      if (entry) ids.add(entry.roomId);
    }
    return ids;
  }, [agentFilter, displayKeys, entryByKey]);

  const commitFilter = useCallback(
    (mutate: (prev: ThreadFilterState) => ThreadFilterState) => {
      if (!outsideView) setFilterState((prev) => mutate(resolveFilterState(prev)));
    },
    [resolveFilterState, outsideView, setFilterState]
  );
  const {
    update: updateFilter,
    search,
    flush: flushSearch,
    clear: clearPendingSearch,
    read: readPendingSearch,
  } = useDebouncedThreadSearch(commitFilter, hasMindroomAgents, {
    crossRoom: true,
    delayMs: 250,
  });
  useEffect(() => {
    clearPendingSearch();
  }, [clearPendingSearch, outsideView]);
  const [searchResetKey, setSearchResetKey] = useState(0);
  const applyView = (state: ThreadFilterState) => {
    if (outsideView) return;
    clearPendingSearch();
    setThreadSortFreezeState(null);
    setFilterState({ ...state, time: state.time });
    setSearchResetKey((key) => key + 1);
  };
  const resetFilters = () => applyView(createDefaultThreadFilterState());
  const getCurrentViewState = () => readPendingSearch(result.effectiveFilterState);
  const handleOpenThread = useCallback(
    (roomId: string, threadRootId: string, listOrder?: ThreadListOrder) =>
      navigateRoomThread(roomId, threadRootId, undefined, {
        returnToOrigin: true,
        overviewCard: getCrossRoomThreadIndexKey(roomId, threadRootId),
        listOrder,
      }),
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

  const countPending = !checkpoint.ready || (!!space && !standalonesReady);
  const isSettled =
    !countPending &&
    indexSnapshot.bootstrapped &&
    (outsideView || (threadListsSettled && standalonesReady));
  const showLoading =
    !isSettled &&
    (countPending || nativeIOS ? displayKeys.length === 0 : result.scopedTotalCount === 0) &&
    (!filterState.scope || activeRoomIds.length > 0);
  // A filter that matches no visible threads is not the same as hiding the whole scope.
  const allIgnored =
    isSettled &&
    result.scopedTotalCount === 0 &&
    result.ignoredCount > 0 &&
    effectiveIgnoredFilter(result.effectiveFilterState) === 'exclude';
  const hideEmptyState = (!!space && countPending) || showLoading || allIgnored;
  const emptyKey: AllThreadsEmptyKey | undefined =
    hideEmptyState ||
    showsFilteredEmptyState(
      displayKeys.length,
      result.scopedTotalCount,
      result.effectiveFilterState
    )
      ? undefined
      : conversationRooms.length === 0
        ? 'no-rooms'
        : allEntries.length === 0
          ? 'no-threads'
          : displayKeys.length === 0
            ? 'no-matching'
            : undefined;

  return {
    threadMembers,
    scopeKey: outsideView ? `${scopeKey}:needsYouOutside` : scopeKey,
    scopeActive: hasThreadScopeRules(result.effectiveFilterState.scope),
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
    layout,
    sectionControls,
    pinnedKeys,
    snoozeNow,
    metaVersion,
    isSettled,
    countPending,
    hideCountTotal: typeof withinDays === 'number',
    showLoading,
    allIgnored,
    hideEmptyState,
    emptyKey,
    effectiveSortFreezeState,
    sortControlSignature,
    setThreadSortFreezeState,
    updateFilter,
    onSelectLayout,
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
  };
}
