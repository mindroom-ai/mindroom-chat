import { useHomeserverUnreachable } from '../../matrix/client/homeserverReachability';
import type { LocalThreadSignalEvents } from '../cross-room/threadSignals';
import type { ComponentProps, CSSProperties } from 'react';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Text } from 'folds';
import { useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { setRoomEventPinned } from '../../event-store/threads/threadPinning';
import { getResolvableThreadRootEvent } from '../../event-store/threads/threadResolvableRoot';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { useInFlightKeys } from '../../lib/hooks/useInFlightKeys';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getRoomStatePermissions } from '../../matrix/room';
import { StateEvent } from '../../matrix/types/room';
import type { ThreadListOrder } from '../../navigation/threadListOrder';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import { getCrossRoomThreadIndexKey } from '../../threads/cross-room/crossRoomThreadIndexKey';
import type {
  CompactThreadSection,
  CompactThreadSectionId,
} from '../../threads/overview/compactThreadSections';
import * as compactCss from '../../threads/overview/CompactRoomView.css';
import { navigationIn } from '../overview/compactCardKeys';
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

// About one two-line card at the default text size, until the card is measured in the window.
const PROVISIONAL_CARD_HEIGHT = 96;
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
  onOpenThread: (roomId: string, threadRootId: string, order?: ThreadListOrder) => void;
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
  const cardEntry = (id: string) => {
    const entry = entryByKey.get(id);
    return entry && roomsById.has(entry.roomId) ? entry : undefined;
  };
  // The app-wide list holds a place for every card it can draw and measures each one on entry.
  const estimateCardHeight = (id: string) => (cardEntry(id) ? PROVISIONAL_CARD_HEIGHT : undefined);
  // Offline recovery places a cold list on measured offsets, as it did. The choice is made once,
  // with the first cards, so a later connection change neither drops held places nor sweeps.
  const estimated = useRef<boolean | undefined>(undefined);
  if (estimated.current === undefined && entryKeys.length > 0) estimated.current = !unreachable;
  const listHost = useRef<HTMLDivElement>(null);
  const listOpen = useLatestRef({ onOpenThread, cardEntry });
  const openFromList = useCallback(
    (roomId: string, rootId: string) => {
      const current = listOpen.current;
      const order = navigationIn(listHost.current)?.ids.flatMap((id) => {
        const entry = current.cardEntry(id);
        return entry ? [{ roomId: entry.roomId, threadId: entry.threadRootId }] : [];
      });
      current.onOpenThread(roomId, rootId, order);
    },
    [listOpen]
  );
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
      hostRef={listHost}
      findListRef={findListRef}
      onOpenFindCard={(id) => {
        const entry = entryByKey.get(id);
        if (entry) openFromList(entry.roomId, entry.threadRootId);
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
      hasCard={(id) => !!cardEntry(id)}
      estimateCardHeight={appWide && estimated.current ? estimateCardHeight : undefined}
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
      pinError={pinError}
      passive={passive}
      notice={notice}
      noticeWhenAllFolded={countPending ? loadingNotice : undefined}
      onToggleFold={onToggleSectionFold}
      onReorder={onReorderSections}
      prepareResolve={(key) => {
        const entry = entryByKey.get(key);
        const room = entry && roomsByIdRef.current.get(entry.roomId)?.room;
        if (
          !entry ||
          !room ||
          !permissionsByRoom.get(entry.roomId)?.canToggle ||
          resolvingKeys.has(key) ||
          !getResolvableThreadRootEvent(room, entry.threadRootId)
        )
          return undefined;
        return () =>
          runThreadTask(entry.roomId, entry.threadRootId, !entry.threadRecord.status.isResolved);
      }}
      onOpenThread={({ roomId, rootId }) => openFromList(roomId, rootId)}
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
            onOpenThread={openFromList}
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
