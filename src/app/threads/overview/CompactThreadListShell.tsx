import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { CSSProperties, ReactNode, Ref, RefObject } from 'react';
import { Box } from 'folds';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { useTranslation } from 'react-i18next';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import { isThreadPinned, subscribePendingPins } from '../../event-store/threads/threadPinning';
import type { ReportScrollViewport, ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { getThreadPrimarySummaryText } from '../../event-store/threads/threadPresentation';
import { subscribePendingThreadTags } from '../tags/threadTagPending';
import type { PrepareResolveWrite } from '../tags/useMutateThreadTags';
import {
  COMPACT_LIST_TIER_ORDER,
  compactListBlockGroups,
  compactListTiers,
  listedTimeBandBlockGroups,
  type CompactStaleBoundary,
} from './compactBlockGroups';
import { findCompactCard } from './compactCardKeys';
import {
  useResolveReturn,
  type PrepareCardResolve,
  type ResolveDepartureLayout,
} from './resolveReturn';
import type { CompactFocusRequest } from './compactFocusRequest';
import { CompactRoomColumnsBody } from './CompactRoomColumnsBody';
import { CompactRoomVerticalBody } from './CompactRoomVerticalBody';
import * as css from './CompactRoomView.css';
import {
  holdCompactRowOrder,
  holdCompactSectionOrder,
  sectionRowKey,
  step,
} from './compactShownOrder';
import {
  CompactThreadActionsMenu,
  type ThreadActionsMenuState,
  useThreadActionsMenu,
} from './CompactThreadActionsMenu';
import {
  COMPACT_THREAD_SECTION_ORDER,
  type CompactThreadSection,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { ThreadCardDetails } from './ThreadCardDetails';
import type { CompactBodyCards } from './useCompactBodyCards';
import { useCompactListLayout } from './useCompactListLayout';
import { useFocusedThreadCardKeys } from './useFocusedThreadCardKeys';
import { usePointerPressOverCards } from './useCompactScrollFallback';
import type { ThreadListFindHandle } from './useThreadListFind';

type CardInteraction = {
  pinned: boolean;
  menuOpen: boolean;
  viewModel?: CompactThreadCardViewModel;
  openMenu: (menu: ThreadActionsMenuState) => void;
  prepareWrite?: PrepareCardResolve;
};

type CompactThreadListShellProps = {
  variant: 'room' | 'page';
  scopeKey: string;
  hostRef?: RefObject<HTMLDivElement | null>;
  hostClassName?: string;
  contentStyle?: CSSProperties;
  itemIds: readonly string[];
  beforeResolve?: ResolveDepartureLayout;
  pinnedIds?: readonly string[];
  sections?: readonly CompactThreadSection[];
  sectionOrder?: readonly CompactThreadSectionId[];
  foldedSections: readonly CompactThreadSectionId[];
  expandDone?: boolean;
  columnsMode?: boolean | null;
  suppressColumns?: boolean;
  countsSettled?: boolean;
  countPending?: boolean | undefined;
  restorePending?: boolean;
  emptyNeedsYouFiltered?: boolean;
  filterScopeKey?: string;
  ignoredFilter?: ThreadFilterState['ignored'];
  timeBands: boolean;
  staleCleanup?: CompactStaleBoundary & {
    onOpen: (opener: HTMLElement, scopeIds?: ReadonlySet<string>) => void;
  };
  scopeStaleCleanup?: boolean;
  needsYouActivityTs?: ReadonlyMap<string, number>;
  passive?: boolean;
  animateResolveDeparture?: boolean;
  memory: ScrollAnchorMemory;
  focusRequest?: CompactFocusRequest;
  focusScope?: string;
  filterBarShown?: boolean;
  unreachable?: boolean;
  indexPending?: boolean;
  onViewport?: ReportScrollViewport;
  scrollbarClassName?: string;
  emptyContent?: ReactNode;
  centerEmptyContent?: boolean;
  notice?: ReactNode;
  noticeWhenAllFolded?: ReactNode;
  pinError: boolean;
  singleRoom?: CompactBodyCards['singleRoom'];
  records: ReadonlyMap<string, unknown>;
  resolveRoom?: (roomId: string) => Room | undefined;
  getCardId?: (roomId: string, rootId: string) => string;
  getRowId?: (row: Element) => string | undefined;
  getRecord: (id: string) => ThreadRecord | undefined;
  getActivityTs: (id: string) => number | undefined;
  hasCard?: (id: string) => boolean;
  renderCard: (
    id: string,
    ref: RefObject<HTMLDivElement | null>,
    interaction: CardInteraction
  ) => ReactNode;
  onToggleFold: (id: CompactThreadSectionId) => void;
  onReorder: (order: CompactThreadSectionId[]) => void;
  findListRef?: Ref<ThreadListFindHandle>;
  onOpenFindCard?: (id: string) => void;
  onOpenThread: (menu: ThreadActionsMenuState) => void;
  prepareResolve: (id: string) => ((prepareWrite?: PrepareResolveWrite) => void) | undefined;
};

function getMenuSummaryText(
  menu: ThreadActionsMenuState,
  singleRoom: CompactBodyCards['singleRoom'],
  record: ThreadRecord | undefined
) {
  if (!singleRoom && record) return getThreadPrimarySummaryText(record.presentation);
  const model = singleRoom?.viewModelByRootRef.current.get(menu.rootId) ?? menu.viewModel;
  return model.primarySummaryText;
}

const NO_PINS: readonly string[] = [];
const NO_BYPASS: ReadonlySet<string> = new Set();

type ShownOrder = {
  scopeKey: string;
  filterScopeKey: string;
  sections?: readonly CompactThreadSection[];
  rows: readonly string[];
  provisional: boolean;
  tiers?: ReturnType<typeof compactListTiers>;
};

export function CompactThreadListShell(props: CompactThreadListShellProps) {
  const { t } = useTranslation();
  const {
    variant,
    scopeKey,
    singleRoom,
    itemIds: liveIds,
    sections: liveSections,
    sectionOrder,
    foldedSections,
    filterScopeKey = '',
    restorePending = false,
    pinnedIds = NO_PINS,
    passive = false,
    resolveRoom,
    getActivityTs,
    getCardId,
  } = props;
  const internalHostRef = useRef<HTMLDivElement>(null);
  const resolvedHostRef = props.hostRef ?? internalHostRef;
  const listSelector =
    variant === 'room' ? '[data-compact-room-view]' : '[data-space-threads-list]';
  const { menu, openMenu, clearMenu, closeMenu } = useThreadActionsMenu({
    listRef: resolvedHostRef,
    listSelector,
    scopeKey,
    ignoredFilter: props.ignoredFilter,
    passive,
  });
  const room = singleRoom?.room;
  const roomId = room?.roomId;
  const menuTarget = menu && (room?.roomId === menu.roomId ? room : resolveRoom?.(menu.roomId));
  const menuKey =
    menu && menuTarget ? (getCardId?.(menu.roomId, menu.rootId) ?? menu.rootId) : undefined;
  const menuRecord = menuKey === undefined ? undefined : props.getRecord(menuKey);
  useLayoutEffect(() => {
    if (menu && !menuTarget) clearMenu(menu);
  }, [clearMenu, menu, menuTarget]);

  const { pointerPressed, pressRef, mouseHovering, ...pointerHandlers } =
    usePointerPressOverCards();
  const hardHeld = !passive && (pointerPressed || !!menu);
  const hoverHeld = !passive && mouseHovering;
  const orderHeld = hardHeld || hoverHeld;
  const pins = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const pinsRef = useRef(pins);
  useLayoutEffect(() => {
    pinsRef.current = pins;
  }, [pins]);
  const [localBypass, setLocalBypass] = useState(NO_BYPASS);
  useLayoutEffect(() => {
    setLocalBypass(NO_BYPASS);
  }, [filterScopeKey, orderHeld, room, scopeKey]);
  useLayoutEffect(() => {
    if (!orderHeld) return undefined;
    const markBypass = (id: string) =>
      setLocalBypass((ids) => (ids.has(id) ? ids : new Set(ids).add(id)));
    // Record through presses and menus too, but only let their changes move on soft hold.
    const stopTags = subscribePendingThreadTags((changedRoom, rootId, local) => {
      if (!local || (room ?? resolveRoom?.(changedRoom.roomId)) !== changedRoom) return;
      markBypass(getCardId?.(changedRoom.roomId, rootId) ?? rootId);
    });
    const stopPins = subscribePendingPins((changedRoom, rootId) => {
      if (rootId === undefined || (roomId !== undefined && changedRoom.roomId !== roomId)) return;
      const id = getCardId?.(changedRoom.roomId, rootId) ?? rootId;
      if (pinsRef.current.has(id) === isThreadPinned(changedRoom, rootId)) return;
      markBypass(id);
    });
    return () => {
      stopTags();
      stopPins();
    };
  }, [getCardId, orderHeld, resolveRoom, room, roomId]);
  const doneForcedOpen = Boolean(liveSections && props.expandDone);
  const folded = useMemo(
    () => (doneForcedOpen ? foldedSections.filter((id) => id !== 'done') : foldedSections),
    [doneForcedOpen, foldedSections]
  );
  const projectedDeparture = (id: string) => {
    if (pins.has(id)) return false;
    const record = props.getRecord(id);
    const absent = !liveIds.includes(id);
    // Needs you can drop the record: absence only counts once that projection has settled.
    if (!record) return props.countsSettled && absent ? true : undefined;
    if (!record.status.isResolved) return undefined;
    return absent || !!liveSections?.find((section) => section.id === 'done')?.rootIds.includes(id);
  };
  const {
    ownsMotion,
    remember: rememberCard,
    prepare: prepareWrite,
    directId,
    originPressed,
    acceptAnchorScroll,
    restoreOffset,
    stage,
    showInViewport,
  } = useResolveReturn(
    resolvedHostRef,
    props.animateResolveDeparture ?? false,
    scopeKey,
    // A remount can render temporary vertical sections before measuring for Columns.
    props.columnsMode === null
      ? undefined
      : JSON.stringify([filterScopeKey, !!liveSections, props.columnsMode ?? false, folded]),
    passive,
    pressRef,
    (id) => (room?.roomId === id ? room : resolveRoom?.(id)),
    projectedDeparture,
    props.beforeResolve,
    ({ id }, keyboardBack) =>
      Boolean(props.focusRequest) ||
      (variant === 'room' &&
        keyboardBack &&
        (liveSections
          ? liveSections.some(
              (section) => !folded.includes(section.id) && section.rootIds.includes(id)
            )
          : liveIds.includes(id)))
  );
  const itemIds = stage?.itemIds ?? liveIds;
  const sections = stage?.sections ?? liveSections;
  useFocusedThreadCardKeys({
    hostRef: resolvedHostRef,
    listSelector,
    blocked: !!(passive || menu),
    pins,
    prepareResolve: props.prepareResolve,
    prepareWrite,
  });
  // Let the resolved card move without releasing the order of the other cards.
  const departingId = directId && projectedDeparture(directId) ? directId : undefined;
  const softBypass = hoverHeld && !hardHeld && localBypass.size ? localBypass : undefined;
  const bypassIds =
    orderHeld && (!pointerPressed || originPressed) && departingId
      ? new Set(softBypass).add(departingId)
      : softBypass;
  const shownRef = useRef<ShownOrder>(undefined);
  const getHeldOrder = useCallback(() => {
    const shown = shownRef.current;
    // Resolve Back starts from today's order; no pointer from the old visit owns it.
    return !restoreOffset &&
      orderHeld &&
      shown?.scopeKey === scopeKey &&
      shown.filterScopeKey === filterScopeKey
      ? shown
      : undefined;
  }, [filterScopeKey, orderHeld, restoreOffset, scopeKey]);
  const held = getHeldOrder();
  // Defer discoveries until release, even if the catalogue finishes during this hold.
  const deferArrivals = held && (held.provisional || (restorePending && held.rows.length > 0));
  const heldSections = useMemo(() => {
    const shown = getHeldOrder()?.sections;
    if (!shown || !sections?.length) return sections;
    return holdCompactSectionOrder(shown, sections, sectionOrder ?? COMPACT_THREAD_SECTION_ORDER, {
      bypassIds,
      deferArrivals,
      departingId,
    });
  }, [bypassIds, deferArrivals, departingId, getHeldOrder, sectionOrder, sections]);
  const listedRows = useMemo(
    () =>
      heldSections?.flatMap(({ id, rootIds }) => [
        sectionRowKey(id),
        ...(folded.includes(id) ? [] : rootIds),
      ]) ?? itemIds,
    [folded, heldSections, itemIds]
  );
  const flat = !heldSections;
  const { rows: shownRows, tiers } = useMemo(() => {
    if (!flat) return { rows: listedRows };
    const held = getHeldOrder();
    if (variant === 'room') {
      const live = compactListTiers(listedRows, pins);
      const displayed = held
        ? step(
            // On leaving Sections, only visible rows survive and there was no separate tier.
            held.tiers ?? compactListTiers(held.rows, pins),
            live,
            true,
            COMPACT_LIST_TIER_ORDER,
            bypassIds,
            // A changed pin joins its destination tier as a new arrival, not in a reserved slot.
            NO_BYPASS
          )
        : live;
      return { rows: displayed.flatMap((tier) => tier.rootIds), tiers: displayed };
    }
    if (held && deferArrivals) {
      const live = new Set(listedRows);
      return { rows: held.rows.filter((id) => live.has(id)) };
    }
    return { rows: held ? holdCompactRowOrder(held.rows, listedRows) : listedRows };
  }, [bypassIds, deferArrivals, flat, getHeldOrder, listedRows, pins, variant]);
  useLayoutEffect(() => {
    if (stage) return;
    shownRef.current = {
      scopeKey,
      filterScopeKey,
      sections: heldSections,
      rows: shownRows,
      provisional: deferArrivals || (restorePending && shownRows.length > 0),
      tiers,
    };
  }, [
    deferArrivals,
    filterScopeKey,
    heldSections,
    restorePending,
    scopeKey,
    shownRows,
    stage,
    tiers,
  ]);

  const columnsShown = Boolean(
    props.columnsMode && heldSections && (stage || !props.suppressColumns) && itemIds.length > 0
  );
  // Only show the folded notice when no cards are displayed, including while the order is held.
  const notice =
    (stage ? undefined : props.notice) ??
    (props.noticeWhenAllFolded && heldSections?.length && listedRows.length === heldSections.length
      ? props.noticeWhenAllFolded
      : undefined);
  const loading = Boolean(props.indexPending && !props.unreachable);
  const emptyCopyReady = (props.countsSettled ?? !loading) && !loading && !deferArrivals;
  const emptyNeedsYouLabel = emptyCopyReady
    ? t(props.emptyNeedsYouFiltered ? 'threadNav.emptyNeedsYouFiltered' : 'threadNav.emptyNeedsYou')
    : undefined;
  const flatGroups = useCallback(
    (now: number | undefined, stale?: CompactStaleBoundary) =>
      tiers
        ? compactListBlockGroups(tiers, getActivityTs, now, stale)
        : listedTimeBandBlockGroups(shownRows, getActivityTs, now),
    [getActivityTs, shownRows, tiers]
  );
  const roomStaleCleanup = props.staleCleanup;
  const staleScopeIds = props.scopeStaleCleanup ? liveIds : undefined;
  const staleCleanup = useMemo(() => {
    if (!roomStaleCleanup || !staleScopeIds) return roomStaleCleanup;
    return {
      ...roomStaleCleanup,
      count: staleScopeIds.filter((id) => roomStaleCleanup.eligibleIds.has(id)).length,
      onOpen: (opener: HTMLElement) => roomStaleCleanup.onOpen(opener, new Set(staleScopeIds)),
    };
  }, [roomStaleCleanup, staleScopeIds]);
  const { sectionCounts, bucketMotion, groupDescriptors, bandBeforeId, quietStaleAction } =
    useCompactListLayout({
      scopeKey,
      filterScopeKey,
      countsSettled: props.countsSettled ?? false,
      timeBands: props.timeBands,
      staleCleanup,
      needsYouActivityTs: stage?.needsYouActivityTs ?? props.needsYouActivityTs,
      countSections: liveSections,
      layoutSections: heldSections,
      columnsShown,
      folded,
      pins,
      flatGroups,
    });

  useImperativeHandle(props.findListRef, () => (preferred) => {
    const ids = groupDescriptors
      .flatMap(({ rootIds }) => rootIds)
      .filter((id) => props.hasCard?.(id) !== false);
    const focusedId =
      preferred &&
      (props.getRowId?.(preferred.closest('[data-scroll-anchor]') ?? preferred) ??
        preferred.dataset.threadRootId);
    const match = focusedId && ids.includes(focusedId) ? focusedId : ids[0];
    if (match) {
      rememberCard?.(findCompactCard(resolvedHostRef.current, match));
      props.onOpenFindCard?.(match);
    }
  });

  const sharedInteractionProps = {
    style: props.contentStyle,
    'data-order-held': orderHeld || undefined,
    ...(passive ? {} : pointerHandlers),
  };
  const cards: CompactBodyCards = {
    singleRoom,
    hasCard: props.hasCard,
    renderCard: (id, ref, viewModel) =>
      props.renderCard(id, ref, {
        pinned: pins.has(id),
        menuOpen: menuKey === id,
        openMenu,
        prepareWrite,
        viewModel,
      }),
  };
  return (
    <Box
      ref={resolvedHostRef}
      className={props.hostClassName ?? css.Host}
      data-compact-room-list={variant === 'room' ? '' : undefined}
      onClickCapture={
        rememberCard &&
        ((event) => {
          if (!(event.target instanceof Element)) return;
          rememberCard(
            event.target.closest<HTMLElement>('button[data-thread-root-id]') ?? undefined
          );
        })
      }
    >
      {columnsShown && heldSections ? (
        <CompactRoomColumnsBody
          variant={variant}
          scopeKey={scopeKey}
          cards={cards}
          getRowId={props.getRowId}
          getRecord={props.getRecord}
          memory={props.memory}
          restoreOffset={restoreOffset}
          focusRequest={props.focusRequest}
          pinError={props.pinError}
          notice={notice}
          sections={heldSections}
          departingId={stage?.id}
          sectionOrder={sectionOrder}
          folded={folded}
          sectionCounts={sectionCounts}
          countPending={props.countPending}
          emptyNeedsYouLabel={emptyNeedsYouLabel}
          bucketMotion={bucketMotion}
          bandBeforeId={bandBeforeId}
          boardProps={sharedInteractionProps}
          menuProtectedId={menuKey}
          onViewport={props.onViewport}
          quietStaleAction={quietStaleAction}
          fixedDone={doneForcedOpen}
          onToggleFold={props.onToggleFold}
          onReorder={props.onReorder}
        />
      ) : (
        <CompactRoomVerticalBody
          variant={variant}
          scopeKey={scopeKey}
          cards={cards}
          getRowId={props.getRowId}
          records={props.records}
          memory={props.memory}
          restoreOffset={restoreOffset}
          focusRequest={props.focusRequest}
          focusScope={props.focusScope}
          pinError={props.pinError}
          passive={passive}
          resolveOwnsMotion={ownsMotion}
          onResolveViewportReady={showInViewport}
          onAnchorScroll={departingId ? acceptAnchorScroll : undefined}
          indexPending={loading}
          deferRestore={deferArrivals === true}
          onViewport={props.onViewport}
          groupDescriptors={groupDescriptors}
          departingId={stage?.id}
          folded={folded}
          sectionCounts={sectionCounts}
          countPending={props.countPending}
          emptyNeedsYouLabel={emptyNeedsYouLabel}
          bucketMotion={bucketMotion}
          shownRows={shownRows}
          pinnedIds={tiers?.find(({ id }) => id === 'pinned')?.rootIds ?? pinnedIds}
          filterBarShown={props.filterBarShown}
          menuProtectedId={menuKey}
          emptyContent={stage ? undefined : props.emptyContent}
          centerEmptyContent={props.centerEmptyContent}
          notice={notice}
          listProps={sharedInteractionProps}
          scrollbarClassName={props.scrollbarClassName}
          quietStaleAction={quietStaleAction}
          fixedDone={doneForcedOpen}
          onToggleFold={props.onToggleFold}
        />
      )}
      <ThreadCardDetails
        room={room}
        resolveRoom={resolveRoom}
        scopeKey={scopeKey}
        listRef={resolvedHostRef}
        menuOpen={!!menu}
        disabled={passive}
      />
      {menu && menuTarget && menuKey !== undefined && (
        <CompactThreadActionsMenu
          key={`${menuKey}:${menu.initialDialog ?? ''}`}
          room={menuTarget}
          rootId={menu.rootId}
          crossRoom={variant === 'page'}
          threadRecord={menuRecord}
          summaryText={getMenuSummaryText(menu, singleRoom, menuRecord)}
          anchor={menu.anchor}
          initialDialog={menu.initialDialog}
          prepareResolve={prepareWrite && ((stillResolved) => prepareWrite(menuKey, stillResolved))}
          onClose={(nextIgnored) => closeMenu(menu, menuKey, nextIgnored)}
          onOpenThread={() => {
            if (clearMenu(menu)) {
              rememberCard?.(findCompactCard(resolvedHostRef.current, menuKey));
              props.onOpenThread(menu);
            }
          }}
        />
      )}
    </Box>
  );
}
