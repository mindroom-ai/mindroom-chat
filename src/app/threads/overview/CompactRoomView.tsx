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
import { getThreadRecordActivityTs } from '../../event-store/threads/threadRecordActivity';
import { getResolvableThreadRootEvent } from '../../event-store/threads/threadResolvableRoot';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import { useThreadPinning } from '../../event-store/threads/useThreadPinning';
import { useHomeserverUnreachable } from '../../matrix/client/homeserverReachability';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import * as overlay from '../../ui/styles/RoomOverlay.css';
import { useToggleThreadResolution } from '../tags/useRoomThreadTags';
import { navigationIn } from './compactCardKeys';
import type { CompactFocusRequest } from './compactFocusRequest';
import { CompactRoomEmptyState, type CompactRoomEmptyStateConfig } from './CompactRoomEmptyState';
import { getCompactRoomSectionsAtom } from './compactRoomSections';
import * as css from './CompactRoomView.css';
import { CompactThreadCardRow } from './CompactThreadCardRow';
import { CompactThreadListShell } from './CompactThreadListShell';
import {
  isNeedsYouEmptyFiltered,
  shouldKeepEmptyNeedsYou,
  type CompactLaterSort,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { useCompactThreadSections } from './useCompactThreadSections';

export type CompactRoomViewProps = {
  room: Room;
  threadRootIds: string[];
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  onThreadClick: (
    threadRootId: string,
    summaryText?: string,
    orderedIds?: readonly string[]
  ) => void;
  compactRoomScrollStateRef: MutableRefObject<ScrollAnchorMemory>;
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
   * Set while the cards show in sections (Open, Working, Later, Quiet and Done, each folding
   * own): the snooze clock the list was filtered at (`useThreadIndex`'s `snoozeNow`), which the
   * sections classify at too, so they show what the selected tab does.
   */
  sectionsNow?: number;
  /** Transpose workflow sections into side-by-side collapsible columns (wide panes only). */
  columnsMode?: boolean;
  /** Reveal the Done section when the filter includes only resolved threads. */
  expandDone?: boolean;
  /** Filter context and actions for the rich empty state when filters hide every thread. */
  emptyState?: CompactRoomEmptyStateConfig;
};

export function CompactRoomView({
  room,
  threadRootIds,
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
  const laterSort =
    sectionsNow !== undefined && !shellProps.columnsMode ? sectionsChoice.laterSort : undefined;
  const setLaterSort = useCallback(
    (sort: CompactLaterSort) => updateSectionsChoice({ type: 'SET_LATER_SORT', sort }),
    [updateSectionsChoice]
  );
  const sectionResult = useCompactThreadSections({
    room,
    now: sectionsNow,
    threadRootIds,
    threadRecordMap,
    pinnedRootIds,
    sectionOrder: sectionsChoice.order,
    laterSort,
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
    handlersRef.current.onThreadClick(
      clickedThreadRootId,
      viewModel?.recentThreadSummaryText,
      navigationIn(viewRef.current)?.ids
    );
  }, []);
  const handleSetResolved = useCallback((threadRootId: string, resolved: boolean) => {
    void handlersRef.current.setResolved(threadRootId, resolved);
  }, []);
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
      pinnedIds={pinnedRootIds}
      records={threadRecordMap}
      getRecord={getRecord}
      getActivityTs={getActivityTs}
      sections={sectionResult?.sections}
      needsYouActivityTs={sectionResult?.needsYouActivityTs}
      sectionOrder={sectionsChoice.order}
      laterSort={
        laterSort &&
        sectionResult && {
          value: laterSort,
          onChange: setLaterSort,
          compare: sectionResult.compareLater,
        }
      }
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
        return () => handleSetResolved(id, !model.isResolved);
      }}
      onOpenFindCard={handleCardClick}
      onOpenThread={({ rootId }) => handleCardClick(rootId)}
      renderCard={(rootId, scrollRootRef, { pinned, menuOpen, openMenu, viewModel }) =>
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
            onUnsnooze={handleUnsnooze}
            onPin={handlePin}
            onOpenMenu={openMenu}
          />
        )
      }
    />
  );
}
