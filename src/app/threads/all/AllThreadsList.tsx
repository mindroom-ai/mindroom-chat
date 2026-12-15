import { useHomeserverUnreachable } from '../../matrix/client/homeserverReachability';
import type { LocalThreadSignalEvents } from '../cross-room/threadSignals';
import type { ComponentProps, CSSProperties } from 'react';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Text } from 'folds';
import { useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { phoneLayerOpenAtom } from '../../navigation/phoneNavDrawer';
import { finishOverviewCardReturn, overviewCardReturnAt } from '../../routes/historyStack';
import { openOverlay } from '../../shortcuts/shortcutDom';
import {
  findCompactCard,
  focusCompactCard,
  isActiveCompactCard,
  navigationIn,
} from '../overview/compactCardKeys';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { setRoomEventPinned } from '../../event-store/threads/threadPinning';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { useInFlightKeys } from '../../lib/hooks/useInFlightKeys';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getRoomStatePermissions } from '../../matrix/room';
import { StateEvent } from '../../matrix/types/room';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import { getCrossRoomThreadIndexKey } from '../../threads/cross-room/crossRoomThreadIndexKey';
import type {
  CompactThreadSection,
  CompactThreadSectionId,
} from '../../threads/overview/compactThreadSections';
import * as compactCss from '../../threads/overview/CompactRoomView.css';
import { CompactThreadListShell } from '../overview/CompactThreadListShell';
import { setThreadResolved, unsnoozeThread } from '../../threads/tags/useMutateThreadTags';
import type { ReportScrollViewport, ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { overviewInsetStop, Scrollbar } from '../../ui/styles/RoomOverlay.css';
import { AllThreadCardRow } from './AllThreadCardRow';
import { useIsAllThreadsPassive } from './allThreadsPassiveContext';
import type { SpaceRoomItem, ThreadRoomItem } from './roomCatalog';
import * as css from './SpaceThreads.css';

const contentInsetStop = { ...overviewInsetStop, '--room-footer-height': '0px' } as CSSProperties;

const getSpaceRowId = (row: Element): string | undefined => {
  const anchor = row.getAttribute('data-scroll-anchor');
  const roomId = row.getAttribute('data-room-id');
  return anchor ? (roomId ? getCrossRoomThreadIndexKey(roomId, anchor) : anchor) : undefined;
};

export type AllThreadsEmptyKey = 'no-rooms' | 'no-threads' | 'no-matching' | 'outside-needs-you';

const EMPTY_MESSAGE_KEYS = {
  'outside-needs-you': 'threadNav.live.outsideEmpty',
  'no-rooms': 'spaceThreads.empty.noRooms',
  'no-threads': 'spaceThreads.empty.noThreads',
  'no-matching': 'mindroomUi.threads.roomThreadOverview.noThreadsMatchCurrentFilters',
} as const;

export function AllThreadsNotice({
  message,
  loading,
  emptyKey,
}: {
  message: string;
  loading?: boolean;
  emptyKey?: AllThreadsEmptyKey;
}) {
  return (
    <div
      className={compactCss.EmptyState}
      data-space-threads-loading={loading ? 'true' : undefined}
      data-space-threads-empty={emptyKey}
    >
      <Text size="T300" priority="400">
        {message}
      </Text>
    </div>
  );
}

export type AllThreadsListProps = {
  entryKeys: readonly string[];
  entryByKey: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
  sections?: readonly CompactThreadSection[];
  emptyNeedsYouFiltered?: boolean;
  needsYouActivityTs?: ReadonlyMap<string, number>;
  timeBands?: boolean;
  foldedSections: readonly CompactThreadSectionId[];
  expandDone?: boolean;
  sectionOrder?: readonly CompactThreadSectionId[];
  columns?: boolean;
  onToggleSectionFold: (id: CompactThreadSectionId) => void;
  onReorderSections: (order: CompactThreadSectionId[]) => void;
  roomsById: ReadonlyMap<string, SpaceRoomItem & Partial<Pick<ThreadRoomItem, 'badgeLabel'>>>;
  pinnedKeys?: readonly string[];
  showRoomBadge: boolean;
  snoozeNow: number;
  metaVersion: number;
  loadedMembersVersion?: number;
  onRoomMounted?: (roomId: string) => () => void;
  appWide?: boolean;
  showLoading: boolean;
  emptyKey?: AllThreadsEmptyKey;
  scrollMemory: ScrollAnchorMemory;
  scrollMemoryKey: string;
  isSettled: boolean;
  countPending?: boolean;
  cachedRoots?: ReadonlyMap<string, LocalThreadSignalEvents>;
  checkpointRestored?: boolean;
  firstReadPending?: boolean;
  onViewport?: ReportScrollViewport;
  filterScopeKey?: string;
  ignoredFilter?: ThreadFilterState['ignored'];
  onOpenThread: (roomId: string, threadRootId: string) => void;
  findListRef?: ComponentProps<typeof CompactThreadListShell>['findListRef'];
  freeText?: string;
};

export function AllThreadsList({
  entryKeys,
  entryByKey,
  sections,
  emptyNeedsYouFiltered,
  needsYouActivityTs,
  timeBands = false,
  foldedSections,
  expandDone = false,
  sectionOrder,
  columns = false,
  onToggleSectionFold,
  onReorderSections,
  roomsById,
  pinnedKeys,
  showRoomBadge,
  snoozeNow,
  metaVersion,
  loadedMembersVersion = 0,
  onRoomMounted,
  appWide = false,
  showLoading,
  emptyKey,
  scrollMemory,
  scrollMemoryKey,
  isSettled,
  countPending = false,
  cachedRoots,
  checkpointRestored,
  firstReadPending,
  onViewport,
  filterScopeKey = '',
  ignoredFilter,
  onOpenThread,
  findListRef,
  freeText,
}: AllThreadsListProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const unreachable = useHomeserverUnreachable(mx) && appWide;
  const store = useStore();
  const myUserId = mx.getSafeUserId();
  const passive = useIsAllThreadsPassive();
  const paused = usePanePaused();
  const location = useContext(UNSAFE_LocationContext)?.location;
  const cardReturn =
    !passive && !paused && location
      ? overviewCardReturnAt(mx, scrollMemoryKey, location)
      : undefined;
  useEffect(() => {
    if (!cardReturn) return undefined;
    // A new reader action ends the return, even when it leaves focus on the body.
    const listen = new AbortController();
    const cancel = () => {
      finishOverviewCardReturn(cardReturn);
      listen.abort();
    };
    const options = { capture: true, passive: true, signal: listen.signal };
    for (const type of ['keydown', 'pointerdown', 'wheel']) {
      window.addEventListener(type, cancel, options);
    }
    return () => listen.abort();
  }, [cardReturn]);
  const restoreCardFocus =
    cardReturn && location
      ? (view: HTMLElement) => {
          if (
            !view.isConnected ||
            overviewCardReturnAt(mx, scrollMemoryKey, location) !== cardReturn
          )
            return;
          const { activeElement, body } = view.ownerDocument;
          if (
            (activeElement && activeElement !== body) ||
            store.get(phoneLayerOpenAtom) ||
            openOverlay() !== 'none' ||
            (isSettled && navigationIn(view)?.ids.includes(cardReturn.id) === false)
          ) {
            finishOverviewCardReturn(cardReturn);
            return;
          }
          // Let the ordinary scroll/anchor restore mount the card. This never asks the
          // virtualizer to materialize a card or moves the list to a different place.
          const card = findCompactCard(view, cardReturn.id);
          if (isActiveCompactCard(card, view) && focusCompactCard(card, { preventScroll: true }))
            finishOverviewCardReturn(cardReturn);
        }
      : undefined;
  const roomsByIdRef = useRef(roomsById);
  useLayoutEffect(() => {
    roomsByIdRef.current = roomsById;
  });

  const permissionsByRoom = useMemo(() => {
    void metaVersion;
    return new Map(
      [...roomsById].map(([roomId, { room }]) => {
        const permissions = getRoomStatePermissions(room);
        return [
          roomId,
          {
            canToggle: permissions.stateEvent(MINDROOM_THREAD_TAGS_EVENT, myUserId),
            canPin: permissions.stateEvent(StateEvent.RoomPinnedEvents, myUserId),
          },
        ];
      })
    );
  }, [metaVersion, myUserId, roomsById]);

  const [resolvingKeys, runResolve] = useInFlightKeys();
  const [pinningRoomIds, runPin] = useInFlightKeys();
  const [pinError, setPinError] = useState(false);

  const runThreadTask = useCallback(
    (roomId: string, rootId: string, resolved?: boolean) => {
      const room = roomsByIdRef.current.get(roomId)?.room;
      if (!room) return;
      const action = resolved === undefined ? 'Unsnooze' : 'Resolve';
      void runResolve(
        getCrossRoomThreadIndexKey(roomId, rootId),
        () =>
          resolved === undefined
            ? unsnoozeThread(mx, room, rootId)
            : setThreadResolved(mx, room, rootId, resolved, store),
        (err) => {
          // eslint-disable-next-line no-console
          console.error(`[SpaceThreadsList] ${action} failed:`, err);
        }
      );
    },
    [mx, runResolve, store]
  );

  const handlePin = useCallback(
    (roomId: string, rootId: string, currentlyPinned: boolean) => {
      const room = roomsByIdRef.current.get(roomId)?.room;
      if (!room) return;
      setPinError(false);
      void runPin(
        roomId,
        () => setRoomEventPinned(mx, room, rootId, !currentlyPinned),
        (err) => {
          setPinError(true);
          // eslint-disable-next-line no-console
          console.error('[SpaceThreadsList] Pin failed:', err);
        }
      );
    },
    [mx, runPin]
  );

  const resolveRoom = useCallback((id: string) => roomsById.get(id)?.room, [roomsById]);
  const getRecord = useCallback((id: string) => entryByKey.get(id)?.threadRecord, [entryByKey]);
  const getActivityTs = useCallback(
    (id: string) => entryByKey.get(id)?.lastActivityTs,
    [entryByKey]
  );
  const hasCard = (id: string) => {
    const entry = entryByKey.get(id);
    return !!entry && roomsById.has(entry.roomId);
  };
  const emptyMessage =
    emptyKey &&
    (appWide && emptyKey === 'no-rooms'
      ? 'allThreads.empty.noRooms'
      : appWide && emptyKey === 'no-threads'
        ? 'threadsPage.noThreads'
        : EMPTY_MESSAGE_KEYS[emptyKey]);
  const loadingNotice = (showLoading || countPending) && (
    <AllThreadsNotice message={t('spaceThreads.loading')} loading />
  );
  const notice = showLoading
    ? loadingNotice
    : emptyMessage && <AllThreadsNotice message={t(emptyMessage)} emptyKey={emptyKey} />;

  return (
    <CompactThreadListShell
      findListRef={findListRef}
      onOpenFindCard={(id) => {
        const entry = entryByKey.get(id);
        if (entry) onOpenThread(entry.roomId, entry.threadRootId);
      }}
      variant="page"
      hostClassName={css.ThreadListHost}
      scrollbarClassName={Scrollbar}
      contentStyle={contentInsetStop}
      scopeKey={scrollMemoryKey}
      itemIds={entryKeys}
      pinnedIds={pinnedKeys}
      records={entryByKey}
      getRecord={getRecord}
      getActivityTs={getActivityTs}
      hasCard={hasCard}
      resolveRoom={resolveRoom}
      getRowId={getSpaceRowId}
      getCardId={getCrossRoomThreadIndexKey}
      sections={sections}
      emptyNeedsYouFiltered={emptyNeedsYouFiltered}
      needsYouActivityTs={needsYouActivityTs}
      sectionOrder={sectionOrder}
      foldedSections={foldedSections}
      expandDone={expandDone}
      columnsMode={columns}
      suppressColumns={showLoading || !!emptyKey}
      countsSettled={isSettled}
      countPending={countPending}
      restorePending={!appWide && firstReadPending}
      filterScopeKey={filterScopeKey}
      ignoredFilter={ignoredFilter}
      timeBands={timeBands}
      memory={scrollMemory}
      indexPending={!isSettled && !checkpointRestored}
      unreachable={unreachable}
      onViewport={onViewport}
      restoreCardFocus={restoreCardFocus}
      pinError={pinError}
      passive={passive}
      notice={notice}
      noticeWhenAllFolded={countPending ? loadingNotice : undefined}
      onToggleFold={onToggleSectionFold}
      onReorder={onReorderSections}
      prepareResolve={(key) => {
        const entry = entryByKey.get(key);
        if (!entry || !permissionsByRoom.get(entry.roomId)?.canToggle || resolvingKeys.has(key))
          return undefined;
        return () =>
          runThreadTask(entry.roomId, entry.threadRootId, !entry.threadRecord.status.isResolved);
      }}
      onOpenThread={({ roomId, rootId }) => onOpenThread(roomId, rootId)}
      renderCard={(key, scrollRootRef, { pinned, menuOpen, openMenu }) => {
        const entry = entryByKey.get(key);
        const roomItem = entry && roomsById.get(entry.roomId);
        if (!entry || !roomItem) return null;
        const permissions = permissionsByRoom.get(entry.roomId);
        return (
          <AllThreadCardRow
            key={entry.key}
            entry={entry}
            local={cachedRoots?.get(entry.key)}
            freeText={freeText}
            ignoredFilter={ignoredFilter}
            roomItem={roomItem}
            onRoomMounted={onRoomMounted}
            scrollRootRef={scrollRootRef}
            showRoomBadge={showRoomBadge}
            pinned={pinned}
            canToggle={permissions?.canToggle ?? false}
            canPin={permissions?.canPin ?? false}
            resolving={resolvingKeys.has(entry.key)}
            pinning={pinningRoomIds.has(entry.roomId)}
            menuOpen={menuOpen}
            passive={passive}
            snoozeNow={snoozeNow}
            metaVersion={metaVersion + loadedMembersVersion}
            onOpenThread={onOpenThread}
            onSetResolved={runThreadTask}
            onUnsnooze={runThreadTask}
            onPin={handlePin}
            onOpenMenu={openMenu}
          />
        );
      }}
    />
  );
}
