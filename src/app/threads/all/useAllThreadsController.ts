import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { getSpaceThreadsDraftKey, spaceThreadsHasDraftAtom } from '../../composer/roomInputDrafts';
import { measureDeepTracePhase } from '../../diagnostics/deepTrace';
import {
  addTagFilter,
  applyFrozenThreadOrder,
  createDefaultThreadFilterState,
  createThreadSortControlSignature,
  effectiveIgnoredFilter,
  hasActiveThreadFilters,
  needsEncryptedThreadEvidence,
  removeTagFilter,
  showsFilteredEmptyState,
  type ThreadFilterState,
  type ThreadSortFreezeState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import {
  hasThreadScopeRules,
  type ScopeRuleId,
  type ScopeRuleMode,
} from '../../event-store/threads/threadFilterScope';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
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
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { effectiveIgnoredThreadsAtom } from '../../preferences/roamingIgnoredThreads';
import { getCrossRoomThreadIndexKey } from '../../threads/cross-room/crossRoomThreadIndex';
import {
  getThreadSignalChangeReader,
  getThreadSignalsReader,
} from '../../threads/cross-room/threadSignalsReader';
import {
  getCompactRoomSectionsAtom,
  type CompactRoomSectionsAction,
  type CompactThreadLayout,
} from '../../threads/overview/compactRoomSections';
import type { CompactThreadSectionId } from '../overview/compactThreadSections';
import { roomThreadFilterAtomFamily } from '../../threads/overview/roomThreadFilterState';
import { useDebouncedThreadSearch } from '../../threads/overview/useDebouncedThreadSearch';
import { useQuietClock, useQuietClockDeadline } from '../../threads/overview/useQuietClock';
import { useThreadTimeNow } from '../../threads/overview/useThreadTimeNow';
import { useThreadSortFreezeController } from '../../threads/overview/threadSortFreezeController';
import { useSnoozeNow } from '../../threads/tags/useSnoozeNow';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { AllThreadsEmptyKey } from './AllThreadsList';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
import { useIsAllThreadsPassive } from './allThreadsPassiveContext';
import { buildRoomScopeGroups, resolveScopeRoomIds, toggleScopeRule } from './roomScopeGroups';
import { ALL_THREADS_SCOPE, getAllThreadsScopeKey, type AllThreadsScope } from './roomCatalog';
import { mergeMultiRoomThreadEntries } from './standaloneThreadEntries';
import { useAllThreadsRooms } from './useAllThreadsRooms';
import { collectSectionHighlights, useSectionHighlightUpdates } from './useSectionHighlights';
import { useVisibleThreadMembers } from './useVisibleThreadMembers';
import { useAllThreadsCheckpoint } from './useAllThreadsCheckpoint';
import { useJoinedRoomThreadLists } from '../page/useJoinedRoomThreadLists';
import { useRoomSignalsVersion } from '../cross-room/useWaitingSignals';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { useLiveThreadWorkflowFromSnapshot } from '../page/useLiveThreadWorkflow';
import { usePausableCrossRoomThreadIndex } from './usePausableCrossRoomThreadIndex';

const EMPTY_PINNED_KEYS: readonly string[] = [];
const NO_OUTSIDE_THREADS: ReturnType<typeof useLiveThreadWorkflowFromSnapshot>['outsideNeedsYou'] =
  [];
// Remember visits for the life of the SDK Space, without retaining thread lists.
const visitedSpaces = new WeakSet<Room>();
const spaceThreadsScrollMemories = new WeakMap<MatrixClient, ScrollAnchorMemory>();
const getSpaceThreadsScrollMemory = (mx: MatrixClient): ScrollAnchorMemory => {
  let memory = spaceThreadsScrollMemories.get(mx);
  if (!memory) spaceThreadsScrollMemories.set(mx, (memory = new Map()));
  return memory;
};

function useCheckpointSignals({
  mx,
  paused,
  outsideView,
  space,
  restored,
  signalRoomIds,
  signalVersions,
  roomLatestActivityTs,
  invalidateCheckpoint,
}: {
  mx: MatrixClient;
  paused: boolean;
  outsideView: boolean;
  space: Room | undefined;
  restored: boolean;
  signalRoomIds: readonly string[];
  signalVersions: ReturnType<typeof useAllThreadsCheckpoint>['signalVersions'];
  roomLatestActivityTs: ReadonlyMap<string, number>;
  invalidateCheckpoint: (() => void) | undefined;
}) {
  const { version: signalNotification } = useRoomSignalsVersion(mx, signalRoomIds, {
    enabled: !paused && !outsideView,
  });

  // An entry/receipt update can have covered this signal already. Filter against the
  // evidence reconciled by the checkpoint, not the later notification about it.
  // Keep subscriptions stable, but only include rooms with cards in the signature.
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

  const [waitingDeadline, wakeWaiting] = useForceUpdate();
  const refreshWaitingSignals = useCallback(() => {
    wakeWaiting();
    invalidateCheckpoint?.();
  }, [invalidateCheckpoint, wakeWaiting]);

  // A live-only view is not a completed restore, even if a card was opened from it.
  useLayoutEffect(() => {
    if (space && !paused && restored) visitedSpaces.add(space);
  }, [restored, paused, space]);
  return { filterSignalsVersion, waitingDeadline, refreshWaitingSignals };
}

// Keep escaping callbacks in narrow module-scope helpers. In JSC, a shared
// JSLexicalEnvironment can retain sibling captures such as the controller's AllThreadsResult.
function useAllThreadsActions({
  mx,
  outsideView,
  hasMindroomAgents,
  defaultFilterState,
  effectiveFilterState,
  setFilterState,
  setThreadSortFreezeState,
  updateCompactSections,
}: {
  mx: MatrixClient;
  outsideView: boolean;
  hasMindroomAgents: boolean;
  defaultFilterState: ThreadFilterState;
  effectiveFilterState: ThreadFilterState;
  setFilterState: Dispatch<SetStateAction<ThreadFilterState | null>>;
  setThreadSortFreezeState: Dispatch<SetStateAction<ThreadSortFreezeState | null>>;
  updateCompactSections: (action: CompactRoomSectionsAction) => void;
}) {
  const { navigateRoom, navigateRoomThread } = useRoomNavigate();
  const commitFilter = useCallback(
    (mutate: (prev: ThreadFilterState) => ThreadFilterState) => {
      if (!outsideView) setFilterState((prev) => mutate(prev ?? defaultFilterState));
    },
    [defaultFilterState, outsideView, setFilterState]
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
    // Natural timeline order is room-only.
    setFilterState(state.sortBy === 'natural' ? { ...state, sortBy: 'lastReply' } : state);
    setSearchResetKey((key) => key + 1);
  };
  const resetFilters = () => applyView(createDefaultThreadFilterState());
  const getCurrentViewState = () => readPendingSearch(effectiveFilterState);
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
  return {
    updateFilter,
    resetFilters,
    toolbarActions: {
      onToggleScope: (id: ScopeRuleId, mode: ScopeRuleMode) =>
        updateFilter((prev) => ({ ...prev, scope: toggleScopeRule(prev.scope, mode, id) })),
      onApplyView: applyView,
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
    },
    getCurrentViewState,
    search,
    flushSearch,
    searchResetKey,
    handleOpenThread,
    handleThreadCreated,
  };
}

export function useAllThreadsController(scope: AllThreadsScope, needsYouOutside?: string) {
  const outsideView = needsYouOutside !== undefined;
  const scopeKey = getAllThreadsScopeKey(scope);
  const global = !outsideView && scope.kind === 'all';
  const space = !outsideView && scope.kind === 'space' ? scope.space : undefined;
  const spaceId = space?.roomId;
  const mx = useMatrixClient();
  const myUserId = mx.getSafeUserId();
  const scrollMemory = getSpaceThreadsScrollMemory(mx);
  const draftKey = getSpaceThreadsDraftKey(myUserId, scopeKey);
  const hasDraft = useAtomValue(useMemo(() => spaceThreadsHasDraftAtom(draftKey), [draftKey]));
  const paused = usePanePaused();
  const passive = useIsAllThreadsPassive();
  const ignoredUsers = useIgnoredUsers();
  const ignoredUsersSet = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);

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
  // Back peeks show live cards without resuming the parked pane's background work.
  const indexSnapshot = usePausableCrossRoomThreadIndex(paused && !passive, mx);
  const { outsideNeedsYou: outsideThreads } = useLiveThreadWorkflowFromSnapshot(indexSnapshot, {
    spaceId: needsYouOutside,
    enabled: outsideView,
    watch: !paused,
  });
  // Space graph updates can repartition the disabled workflow's empty result.
  const outsideNeedsYou = outsideView ? outsideThreads : NO_OUTSIDE_THREADS;

  const [threadSortFreezeState, setThreadSortFreezeState] = useState<ThreadSortFreezeState | null>(
    null
  );

  const ignoredThreads = useAtomValue(effectiveIgnoredThreadsAtom);
  const { orderedSpaceIds } = useOrderedSidebarSpaces();
  const [storedFilterState, setFilterState] = useAtom(
    useMemo(() => roomThreadFilterAtomFamily(myUserId, scopeKey), [myUserId, scopeKey])
  );
  const defaultFilterState = useMemo(() => createDefaultThreadFilterState(), []);
  const filterState = outsideView ? defaultFilterState : (storedFilterState ?? defaultFilterState);
  const [compactSections, updateCompactSections] = useAtom(
    useMemo(() => getCompactRoomSectionsAtom(myUserId), [myUserId])
  );
  const sectionsEnabled = !outsideView && hasMindroomAgents && compactSections.on;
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
  const sectionPinnedKeys = sectionsEnabled ? pinnedKeys : EMPTY_PINNED_KEYS;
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
  // Room scope can be applied to live cards without the catalogue. Other cold filters
  // and sort orders may depend on history or encrypted evidence that is not loaded yet.
  const showLiveWhileRestoring =
    !!space &&
    (visitedSpaces.has(space) ||
      (filterState.sortBy === 'lastReply' &&
        filterState.sortDirection === 'desc' &&
        !hasActiveThreadFilters({ ...filterState, scope: {} })));
  const checkpoint = useAllThreadsCheckpoint({
    mx,
    roomById,
    live: liveEntries,
    liveSource: global ? { index: indexSnapshot, standalone } : undefined,
    paused,
    global: outsideView ? undefined : global,
    space,
    showLiveWhileRestoring,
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
    checkpoint.refresh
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
  const { filterSignalsVersion, waitingDeadline, refreshWaitingSignals } = useCheckpointSignals({
    mx,
    paused,
    outsideView,
    space,
    restored: checkpoint.restored,
    signalRoomIds,
    signalVersions: checkpoint.signalVersions,
    roomLatestActivityTs,
    invalidateCheckpoint: checkpoint.refresh,
  });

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
        groupSections: sectionsEnabled,
        sectionOrder: compactSections.order,
        pinnedKeys: sectionPinnedKeys,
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
    hasMindroomAgents,
    ignoredThreads,
    mx,
    myUserId,
    sectionPinnedKeys,
    quietNow,
    compactSections.order,
    roomsById,
    sectionsEnabled,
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

  const actions = useAllThreadsActions({
    mx,
    outsideView,
    hasMindroomAgents,
    defaultFilterState,
    effectiveFilterState: result.effectiveFilterState,
    setFilterState,
    setThreadSortFreezeState,
    updateCompactSections,
  });

  const countPending = !checkpoint.ready || (!!space && !standalonesReady);
  const isSettled =
    !countPending &&
    indexSnapshot.bootstrapped &&
    (outsideView || (threadListsSettled && standalonesReady));
  const showLoading =
    !isSettled &&
    (countPending ? displayKeys.length === 0 : result.scopedTotalCount === 0) &&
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
    compactSections,
    pinnedKeys,
    sectionsEnabled,
    snoozeNow,
    metaVersion,
    isSettled,
    countPending,
    showLoading,
    allIgnored,
    hideEmptyState,
    emptyKey,
    effectiveSortFreezeState,
    sortControlSignature,
    setThreadSortFreezeState,
    ...actions,
    scrollMemory,
    checkpoint,
  };
}
