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
import { RESOLVED_TAG } from '../../event-store/threads/threadTags';
import { useIOSThreadTap } from '../../lib/hooks/useIOSThreadTap';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { isIOS } from '../../lib/user-agent';
import type { CompactLaterSort } from '../../preferences/compactLaterSort';
import { motionAllowed } from '../../ui/listMotion';
import { cueListFold } from '../../ui/listMotionFold';
import type { ReportScrollViewport, ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { getThreadPrimarySummaryText } from '../../event-store/threads/threadPresentation';
import { subscribePendingThreadTags } from '../tags/threadTagPending';
import {
  COMPACT_LIST_TIER_ORDER,
  compactListBlockGroups,
  compactListTiers,
  listedTimeBandBlockGroups,
  type CompactStaleBoundary,
} from './compactBlockGroups';
import { findCompactCard, isVisibleCompactCard } from './compactCardKeys';
import type { CompactFocusRequest } from './compactFocusRequest';
import { CompactRoomColumnsBody } from './CompactRoomColumnsBody';
import { CompactRoomVerticalBody } from './CompactRoomVerticalBody';
import type { CompactSectionHeaderProps } from './CompactSectionHeader';
import * as css from './CompactRoomView.css';
import { holdCompactRowOrder, sectionRowKey, step } from './compactShownOrder';
import { type ThreadActionsMenuState, useThreadActionsMenu } from './useThreadActionsMenu';
import { LazyThreadActionsMenu } from '../LazyThreadActionsMenu';
import {
  COMPACT_THREAD_SECTION_ORDER,
  compareCompactLaterIds,
  type CompactThreadSection,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { ThreadCardDetails } from './ThreadCardDetails';
import type { CompactBodyCards } from './useCompactBodyCards';
import { useCompactListLayout } from './useCompactListLayout';
import { useThreadListKeys } from './useThreadListKeys';
import { usePointerPressOverCards } from './useCompactScrollFallback';
import type { ThreadListFindHandle } from './useThreadListFind';

type CardInteraction = {
  pinned: boolean;
  menuOpen: boolean;
  viewModel?: CompactThreadCardViewModel;
  openMenu: (menu: ThreadActionsMenuState) => void;
};

type CompactThreadListShellProps = {
  variant: 'room' | 'page';
  scopeKey: string;
  hostRef?: RefObject<HTMLDivElement | null>;
  hostClassName?: string;
  contentStyle?: CSSProperties;
  itemIds: readonly string[];
  pinnedIds?: readonly string[];
  sections?: readonly CompactThreadSection[];
  sectionOrder?: readonly CompactThreadSectionId[];
  laterSort?: CompactSectionHeaderProps['laterSort'] & {
    now: number;
  };
  foldedSections: readonly CompactThreadSectionId[];
  expandDone?: boolean;
  columnsMode?: boolean;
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
  /** A place to hold for a card the list has not measured, or undefined to measure it first. */
  estimateCardHeight?: number;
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
  prepareResolve: (id: string) => (() => void) | undefined;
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
  requestedLaterSort?: CompactLaterSort;
  needsYouActivityTs?: ReadonlyMap<string, number>;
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
    itemIds,
    sections,
    sectionOrder,
    laterSort,
    foldedSections,
    filterScopeKey = '',
    restorePending = false,
    pinnedIds = NO_PINS,
    passive = false,
    resolveRoom,
    getActivityTs,
    getCardId,
    getRecord,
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
  const threadTap = useIOSThreadTap('button[data-thread-root-id]', scopeKey, {
    enabled: !passive && !menu,
  });
  const menuRecord = menuKey === undefined ? undefined : getRecord(menuKey);
  useLayoutEffect(() => {
    if (menu && !menuTarget) clearMenu(menu);
  }, [clearMenu, menu, menuTarget]);

  const cardLookup = useLatestRef({ getCardId, resolveRoom, room });
  useLayoutEffect(() => {
    const doc = globalThis.document;
    if (!doc || passive) return undefined;
    let cue: { id: string; cancel: () => void } | undefined;
    const stop = subscribePendingThreadTags((changedRoom, rootId, local, change) => {
      if (!local || change?.tagName !== RESOLVED_TAG) return;
      const current = cardLookup.current;
      if ((current.room ?? current.resolveRoom?.(changedRoom.roomId)) !== changedRoom) return;
      const id = current.getCardId?.(changedRoom.roomId, rootId) ?? rootId;
      if (!change.added) {
        if (cue?.id === id) cue.cancel();
        return;
      }
      if (!motionAllowed()) return;
      const view = resolvedHostRef.current?.querySelector<HTMLElement>(listSelector);
      if (!view || view.closest('[data-thread-board]')) return;
      const card = findCompactCard(view, id);
      if (!isVisibleCompactCard(card, view)) return;
      const { top, right, bottom, left } = card.getBoundingClientRect();
      if (top >= window.innerHeight || left >= window.innerWidth || bottom <= 0 || right <= 0)
        return;
      const row = card.closest<HTMLElement>('[data-motion-row]');
      if (!row || card.querySelector('[data-compact-card-resolved-badge]')) return;
      cue?.cancel();
      cue = {
        id,
        cancel: cueListFold(row, () => {
          cue = undefined;
        }),
      };
    });
    const hide = () => {
      if (doc.visibilityState === 'hidden') cue?.cancel();
    };
    doc.addEventListener('visibilitychange', hide);
    return () => {
      stop();
      cue?.cancel();
      doc.removeEventListener('visibilitychange', hide);
    };
  }, [cardLookup, listSelector, passive, resolvedHostRef, scopeKey]);

  const { pointerPressed, mouseHovering, ...pointerHandlers } = usePointerPressOverCards();
  const hardHeld = !passive && (pointerPressed || !!menu);
  const hoverHeld = !passive && mouseHovering;
  const orderHeld = hardHeld || hoverHeld;
  const pins = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  useThreadListKeys({
    hostRef: resolvedHostRef,
    listSelector,
    blocked: !!(passive || menu),
    pins,
    prepareResolve: props.prepareResolve,
    standalone: variant === 'page',
  });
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
  // Locally changed cards can move until the hover ends (700 ms rest or leave); others stay held.
  const bypassIds = hoverHeld && !hardHeld && localBypass.size ? localBypass : undefined;
  const laterSortNow = laterSort?.now;
  const shownRef = useRef<ShownOrder>(undefined);
  const getHeldOrder = useCallback(() => {
    const shown = shownRef.current;
    return orderHeld && shown?.scopeKey === scopeKey && shown.filterScopeKey === filterScopeKey
      ? shown
      : undefined;
  }, [filterScopeKey, orderHeld, scopeKey]);
  const held = getHeldOrder();
  const requestedLaterSort = held?.requestedLaterSort;
  // Defer discoveries until release, even if the catalogue finishes during this hold.
  const deferArrivals = held && (held.provisional || (restorePending && held.rows.length > 0));
  const heldSections = useMemo(() => {
    const snapshot = getHeldOrder();
    if (!snapshot?.sections || !sections?.length) return sections;
    const shown = snapshot.sections;
    let live = [...sections];
    if (deferArrivals) {
      const known = new Set(shown.flatMap(({ rootIds }) => rootIds));
      live = live.flatMap(({ id, rootIds }) => {
        const kept = rootIds.filter((rootId) => known.has(rootId));
        return kept.length ? [{ id, rootIds: kept }] : [];
      });
    }
    return step(shown, live, true, sectionOrder ?? COMPACT_THREAD_SECTION_ORDER, {
      bypassIds,
      sortGroup:
        requestedLaterSort && laterSortNow !== undefined
          ? {
              id: 'later',
              compare: compareCompactLaterIds(
                requestedLaterSort,
                laterSortNow,
                pinnedIds,
                getRecord
              ),
            }
          : undefined,
    });
  }, [
    bypassIds,
    deferArrivals,
    getHeldOrder,
    getRecord,
    laterSortNow,
    pinnedIds,
    requestedLaterSort,
    sectionOrder,
    sections,
  ]);
  const doneForcedOpen = Boolean(heldSections && props.expandDone);
  const folded = useMemo(
    () => (doneForcedOpen ? foldedSections.filter((id) => id !== 'done') : foldedSections),
    [doneForcedOpen, foldedSections]
  );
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
            {
              bypassIds,
              // A changed pin joins its destination tier as a new arrival, not in a reserved slot.
              orderBypassIds: NO_BYPASS,
            }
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
  const columnsShown = Boolean(
    props.columnsMode && heldSections && !props.suppressColumns && itemIds.length > 0
  );
  const liveNeedsYouActivityTs = props.needsYouActivityTs;
  const columnNeedsYouActivityTs = useMemo(() => {
    if (!columnsShown || !liveNeedsYouActivityTs) return undefined;
    const shown = getHeldOrder();
    if (!shown?.needsYouActivityTs) return liveNeedsYouActivityTs;
    // A held card may still show in Open after its live timestamp has left that section.
    let timestamps: Map<string, number> | undefined;
    let displayed: Set<string> | undefined;
    for (const id of shown.sections?.find(({ id }) => id === 'needsYou')?.rootIds ?? []) {
      if (liveNeedsYouActivityTs.has(id)) continue;
      const ts = shown.needsYouActivityTs.get(id);
      if (ts === undefined) continue;
      displayed ??= new Set(heldSections?.find(({ id }) => id === 'needsYou')?.rootIds);
      if (displayed.has(id)) (timestamps ??= new Map(liveNeedsYouActivityTs)).set(id, ts);
    }
    return timestamps ?? liveNeedsYouActivityTs;
  }, [columnsShown, getHeldOrder, heldSections, liveNeedsYouActivityTs]);
  useLayoutEffect(() => {
    shownRef.current = {
      scopeKey,
      filterScopeKey,
      sections: heldSections,
      needsYouActivityTs: columnNeedsYouActivityTs,
      rows: shownRows,
      provisional: deferArrivals || (restorePending && shownRows.length > 0),
      tiers,
    };
  }, [
    columnNeedsYouActivityTs,
    deferArrivals,
    filterScopeKey,
    heldSections,
    requestedLaterSort,
    restorePending,
    scopeKey,
    shownRows,
    tiers,
  ]);

  // Only show the folded notice when no cards are displayed, including while the order is held.
  const notice =
    props.notice ??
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
  const staleScopeIds = props.scopeStaleCleanup ? itemIds : undefined;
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
      needsYouActivityTs: columnNeedsYouActivityTs ?? liveNeedsYouActivityTs,
      countSections: sections,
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
    if (match) props.onOpenFindCard?.(match);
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
        viewModel,
      }),
  };
  return (
    <Box
      ref={resolvedHostRef}
      className={props.hostClassName ?? css.Host}
      data-compact-ios={isIOS() || undefined}
      {...threadTap}
      data-compact-room-list={variant === 'room' ? '' : undefined}
    >
      {columnsShown && heldSections ? (
        <CompactRoomColumnsBody
          variant={variant}
          scopeKey={scopeKey}
          cards={cards}
          getRowId={props.getRowId}
          getRecord={getRecord}
          memory={props.memory}
          focusRequest={props.focusRequest}
          pinError={props.pinError}
          notice={notice}
          sections={heldSections}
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
          focusRequest={props.focusRequest}
          focusScope={props.focusScope}
          pinError={props.pinError}
          passive={passive}
          indexPending={loading}
          deferRestore={deferArrivals === true}
          estimateCardHeight={props.estimateCardHeight}
          onViewport={props.onViewport}
          groupDescriptors={groupDescriptors}
          folded={folded}
          sectionCounts={sectionCounts}
          countPending={props.countPending}
          emptyNeedsYouLabel={emptyNeedsYouLabel}
          bucketMotion={bucketMotion}
          shownRows={shownRows}
          pinnedIds={tiers?.find(({ id }) => id === 'pinned')?.rootIds ?? pinnedIds}
          filterBarShown={props.filterBarShown}
          menuProtectedId={menuKey}
          emptyContent={props.emptyContent}
          centerEmptyContent={props.centerEmptyContent}
          notice={notice}
          listProps={sharedInteractionProps}
          scrollbarClassName={props.scrollbarClassName}
          laterSort={
            laterSort && {
              value: laterSort.value,
              onChange: (sort) => {
                // Only this picker can bypass the hold. The next snapshot drops the request.
                const snapshot = getHeldOrder();
                if (snapshot) snapshot.requestedLaterSort = sort;
                laterSort.onChange(sort);
              },
            }
          }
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
        <LazyThreadActionsMenu
          key={`${menuKey}:${menu.initialDialog ?? ''}`}
          room={menuTarget}
          rootId={menu.rootId}
          ownPower={!singleRoom}
          threadRecord={menuRecord}
          summaryText={getMenuSummaryText(menu, singleRoom, menuRecord)}
          anchor={menu.anchor}
          opener={menu.trigger}
          initialDialog={menu.initialDialog}
          onClose={(nextIgnored) => closeMenu(menu, menuKey, nextIgnored)}
          onOpenThread={() => {
            if (clearMenu(menu)) props.onOpenThread(menu);
          }}
        />
      )}
    </Box>
  );
}
