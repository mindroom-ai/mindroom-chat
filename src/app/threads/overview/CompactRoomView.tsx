import {
  type ComponentProps,
  type MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import { Box, Text } from 'folds';
import { useAtom } from 'jotai';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { useTranslation } from 'react-i18next';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { getThreadRecordActivityTs } from '../../event-store/threads/threadRecordOverview';
import { getResolvableThreadRootEvent } from '../../event-store/threads/threadResolvableRoot';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import { useThreadPinning } from '../../event-store/threads/useThreadPinning';
import { useHomeserverUnreachable } from '../../matrix/client/homeserverReachability';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import * as overlay from '../../ui/styles/RoomOverlay.css';
import type { PrepareResolveWrite } from '../tags/useMutateThreadTags';
import { useToggleThreadResolution } from '../tags/useRoomThreadTags';
import type { CompactFocusRequest } from './compactFocusRequest';
import { CompactRoomEmptyState, type CompactRoomEmptyStateConfig } from './CompactRoomEmptyState';
import { getCompactRoomSectionsAtom } from './compactRoomSections';
import * as css from './CompactRoomView.css';
import { CompactThreadCardRow } from './CompactThreadCardRow';
import { CompactThreadListShell } from './CompactThreadListShell';
import {
  isNeedsYouEmptyFiltered,
  shouldKeepEmptyNeedsYou,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { useCompactThreadSections } from './useCompactThreadSections';

export type CompactRoomViewProps = {
  room: Room;
  threadRootIds: string[];
  orderBeforeResolve?: { id: string; itemIds: string[] };
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  onThreadClick: (threadRootId: string, summaryText?: string) => void;
  compactRoomScrollStateRef: MutableRefObject<ScrollAnchorMemory>;
  /** The main overview opts into direct and Back folds; embedded views stay static. */
  animateResolveDeparture?: boolean;
  /** The card the address asks to show, when it asks for one. */
  focusRequest?: CompactFocusRequest;
  /** The thread index is still being read: cards a saved place names may yet arrive. */
  indexPending?: boolean;
  /** Changes with the sort and filters: a key's pending focus does not outlive it. */
  focusScope?: string;
  /** Counts represent the live index only after initial loading and pagination settle. */
  countsSettled?: boolean;
  filterScopeKey?: string;
  effectiveFilterState?: ThreadFilterState;
  ignoredFilter?: ThreadFilterState['ignored'];
  listTimeBandsEnabled?: boolean;
  findListRef?: ComponentProps<typeof CompactThreadListShell>['findListRef'];
  staleCleanup?: ComponentProps<typeof CompactThreadListShell>['staleCleanup'];
  scopeStaleCleanup?: boolean;
  /** Whether the thread filter bar floats over the cards: they move down for it, and glide. */
  filterBarShown?: boolean;
  /**
   * Set while the cards show in sections (Needs you, Working, Later, Quiet and Done, each folding
   * own): the snooze clock the list was filtered at (`useThreadIndex`'s `snoozeNow`), which the
   * sections classify at too, so they show what the selected tab does.
   */
  sectionsNow?: number;
  /** Transpose workflow sections into columns on wide panes; null until width is measured. */
  columnsMode?: boolean | null;
  /** Reveal the Done section when the filter includes only resolved threads. */
  expandDone?: boolean;
  /** Filter context and actions for the rich empty state when filters hide every thread. */
  emptyState?: CompactRoomEmptyStateConfig;
};

export function CompactRoomView({
  room,
  threadRootIds,
  orderBeforeResolve,
  threadRecordMap,
  onThreadClick,
  compactRoomScrollStateRef,
  indexPending,
  effectiveFilterState,
  ignoredFilter,
  listTimeBandsEnabled = false,
  sectionsNow,
  emptyState,
  ...shellProps
}: CompactRoomViewProps) {
  const { t } = useTranslation();
  const viewRef = useRef<HTMLDivElement>(null);
  const pinning = useThreadPinning(room);
  const pins = useMemo(() => new Set(pinning.pinnedEventIds), [pinning.pinnedEventIds]);
  const pinnedRootIds = useMemo(
    () => threadRootIds.filter((rootId) => pins.has(rootId)),
    [pins, threadRootIds]
  );
  const [sectionsChoice, updateSectionsChoice] = useAtom(
    useMemo(() => getCompactRoomSectionsAtom(room.myUserId ?? ''), [room.myUserId])
  );
  const sectionResult = useCompactThreadSections({
    room,
    now: sectionsNow,
    threadRootIds,
    threadRecordMap,
    pinnedRootIds,
    orderBeforeResolve,
    sectionOrder: sectionsChoice.order,
    keepEmptyNeedsYou: shouldKeepEmptyNeedsYou(effectiveFilterState),
  });
  const toggleFold = useCallback(
    (id: CompactThreadSectionId) => updateSectionsChoice({ type: 'TOGGLE_FOLD', id }),
    [updateSectionsChoice]
  );
  const reorderSections = useCallback(
    (order: CompactThreadSectionId[]) => updateSectionsChoice({ type: 'REORDER_SECTIONS', order }),
    [updateSectionsChoice]
  );
  const getRecord = useCallback((id: string) => threadRecordMap.get(id), [threadRecordMap]);
  const getActivityTs = useCallback(
    (id: string) => {
      const record = getRecord(id);
      return record && getThreadRecordActivityTs(record);
    },
    [getRecord]
  );
  const unreachable = useHomeserverUnreachable(room.client);
  const { canToggle, setResolved, unsnooze, updatingThreadRootIds, error } =
    useToggleThreadResolution(room);
  // A fully stable click handler keeps the memoized cards from re-rendering
  // when unrelated threads update; the per-thread summary text and the latest
  // onThreadClick are resolved through refs at click time.
  const viewModelByRootRef = useRef<Map<string, CompactThreadCardViewModel>>(new Map());
  const handlers = { onThreadClick, setResolved, unsnooze, setPinned: pinning.setPinned };
  const handlersRef = useRef(handlers);
  useLayoutEffect(() => {
    handlersRef.current = handlers;
  });
  const handleCardClick = useCallback((clickedThreadRootId: string) => {
    const viewModel = viewModelByRootRef.current.get(clickedThreadRootId);
    handlersRef.current.onThreadClick(clickedThreadRootId, viewModel?.recentThreadSummaryText);
  }, []);
  const handleSetResolved = useCallback(
    (id: string, resolved: boolean, prepare?: PrepareResolveWrite) => {
      const { setResolved } = handlersRef.current;
      if (prepare) void setResolved(id, resolved, prepare);
      else void setResolved(id, resolved);
    },
    []
  );
  const handleUnsnooze = useCallback((threadRootId: string) => {
    void handlersRef.current.unsnooze?.(threadRootId);
  }, []);
  const handlePin = useCallback((threadRootId: string, pinned: boolean) => {
    void handlersRef.current.setPinned(threadRootId, !pinned);
  }, []);
  const restoreListFocus = useCallback(() => {
    viewRef.current
      ?.querySelector<HTMLElement>('[data-compact-room-view]')
      ?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (error) {
      // eslint-disable-next-line no-console
      console.error('[CompactRoomView] Resolve failed:', error);
    }
  }, [error]);

  const showRichEmptyState =
    threadRootIds.length === 0 && emptyState !== undefined && threadRecordMap.size > 0;
  const emptyContent =
    threadRootIds.length > 0 ? undefined : showRichEmptyState ? (
      <CompactRoomEmptyState
        {...emptyState}
        room={room}
        threadRecordMap={threadRecordMap}
        indexPending={indexPending && !unreachable}
        canToggle={canToggle}
        updatingThreadRootIds={updatingThreadRootIds}
        onThreadClick={onThreadClick}
        onSetResolved={handleSetResolved}
        onRestoreFocus={restoreListFocus}
      />
    ) : (
      <Box className={css.EmptyState}>
        <Text size="T300" priority="300">
          {t('mindroomUi.threads.compactRoomView.noThreads')}
        </Text>
      </Box>
    );

  return (
    <CompactThreadListShell
      {...shellProps}
      variant="room"
      scopeKey={room.roomId}
      hostRef={viewRef}
      singleRoom={{ room, records: threadRecordMap, viewModelByRootRef }}
      itemIds={threadRootIds}
      beforeResolve={
        orderBeforeResolve && (sectionsNow === undefined || sectionResult?.beforeResolve)
          ? { ...orderBeforeResolve, ...sectionResult?.beforeResolve }
          : undefined
      }
      pinnedIds={pinnedRootIds}
      records={threadRecordMap}
      getRecord={getRecord}
      getActivityTs={getActivityTs}
      sections={sectionResult?.sections}
      needsYouActivityTs={sectionResult?.needsYouActivityTs}
      sectionOrder={sectionsChoice.order}
      foldedSections={sectionsChoice.folded}
      emptyNeedsYouFiltered={isNeedsYouEmptyFiltered(effectiveFilterState)}
      ignoredFilter={ignoredFilter}
      timeBands={listTimeBandsEnabled}
      memory={compactRoomScrollStateRef.current}
      indexPending={indexPending}
      unreachable={unreachable}
      pinError={!!pinning.error}
      emptyContent={emptyContent}
      centerEmptyContent={showRichEmptyState}
      contentStyle={overlay.overviewInsetStop}
      scrollbarClassName={overlay.Scrollbar}
      onToggleFold={toggleFold}
      onReorder={reorderSections}
      prepareResolve={(id) => {
        const model = viewModelByRootRef.current.get(id);
        if (
          !model ||
          !canToggle ||
          updatingThreadRootIds.has(id) ||
          !getResolvableThreadRootEvent(room, id)
        )
          return undefined;
        return (prepare?: PrepareResolveWrite) => handleSetResolved(id, !model.isResolved, prepare);
      }}
      onOpenFindCard={handleCardClick}
      onOpenThread={({ rootId }) => handleCardClick(rootId)}
      renderCard={(
        rootId,
        scrollRootRef,
        { pinned, menuOpen, openMenu, prepareWrite, viewModel }
      ) =>
        viewModel && (
          <CompactThreadCardRow
            key={rootId}
            room={room}
            scrollRootRef={scrollRootRef}
            viewModel={viewModel}
            freeText={effectiveFilterState?.freeText}
            threadRecord={getRecord(rootId)}
            ignoredFilter={ignoredFilter}
            pinned={pinned}
            canToggle={canToggle}
            canPin={pinning.canPin}
            resolving={updatingThreadRootIds.has(rootId)}
            pinning={pinning.updating}
            menuOpen={menuOpen}
            onThreadClick={handleCardClick}
            onSetResolved={handleSetResolved}
            prepareWrite={prepareWrite}
            onUnsnooze={handleUnsnooze}
            onPin={handlePin}
            onOpenMenu={openMenu}
          />
        )
      }
    />
  );
}
