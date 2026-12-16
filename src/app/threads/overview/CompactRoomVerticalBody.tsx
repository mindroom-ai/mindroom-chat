import {
  type ComponentPropsWithoutRef,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import { Box } from 'folds';
import { useTranslation } from 'react-i18next';
import { usePassivePeek } from '../../lib/hooks/usePaneCollapsed';
import { InsetScrollbar } from '../../ui/InsetScrollbar';
import { MOST_ROWS_IN_MOTION, useListMotion } from '../../ui/listMotion';
import {
  type ReportScrollViewport,
  type ScrollAnchorMemory,
  useScrollAnchorMemory,
} from '../../ui/scrollAnchorMemory';
import type { WorkflowBucketMotion } from './WorkflowBucketChrome';
import type { StaleCleanupAction } from './CompactStaleThreadsDivider';
import * as css from './CompactRoomView.css';
import { CompactCardList, PinFailedAlert, renderCompactSections } from './CompactThreadCardChrome';
import {
  type CompactFocusRequest,
  compactFocusPlace,
  isCompactFocusRequestOpen,
  meetCompactFocusRequest,
} from './compactFocusRequest';
import { type CompactBodyCards, useCompactBodyCards } from './useCompactBodyCards';
import type { CompactBlockGroup } from './compactBlockGroups';
import { sectionOfRow, sectionRowKey } from './compactShownOrder';
import type { CompactThreadSectionId } from './compactThreadSections';
import { useCompactFocusRecovery } from './useCompactFocusRecovery';
import { useCompactScrollFallback } from './useCompactScrollFallback';
import { useVirtualCompactList } from './useVirtualCompactList';

export type CompactListBodyProps = {
  variant: 'room' | 'page';
  scopeKey: string;
  cards: CompactBodyCards;
  getRowId?: (row: Element) => string | undefined;
  memory: ScrollAnchorMemory;
  restoreOffset?: boolean;
  onViewport?: ReportScrollViewport;
  focusRequest?: CompactFocusRequest;
  pinError: boolean;
  notice?: ReactNode;
  departingId?: string;
  menuProtectedId?: string;
  folded: readonly CompactThreadSectionId[];
  sectionCounts: ReadonlyMap<CompactThreadSectionId, number>;
  countPending?: boolean | undefined;
  emptyNeedsYouLabel?: string;
  bucketMotion?: WorkflowBucketMotion;
  fixedDone: boolean;
  quietStaleAction?: StaleCleanupAction;
  onToggleFold: (id: CompactThreadSectionId) => void;
};

export type CompactRoomVerticalBodyProps = CompactListBodyProps & {
  passive: boolean;
  resolveOwnsMotion: boolean;
  onResolveViewportReady?: (view: HTMLElement) => (() => void) | undefined;
  onAnchorScroll?: (view: HTMLElement, previousTop: number) => void;
  groupDescriptors: readonly CompactBlockGroup[];
  shownRows: readonly string[];
  pinnedIds: readonly string[];
  records: ReadonlyMap<string, unknown>;
  focusScope?: string;
  filterBarShown?: boolean;
  indexPending?: boolean;
  deferRestore: boolean;
  emptyContent?: ReactNode;
  centerEmptyContent?: boolean;
  listProps?: Omit<ComponentPropsWithoutRef<'div'>, 'children'>;
  scrollbarClassName?: string;
};

/** Vertical virtualized list body, mounted exclusively when Columns mode is inactive. */
export function CompactRoomVerticalBody({
  variant,
  scopeKey,
  cards,
  passive,
  resolveOwnsMotion,
  onResolveViewportReady,
  onAnchorScroll,
  quietStaleAction,
  groupDescriptors,
  departingId,
  folded,
  sectionCounts,
  countPending,
  emptyNeedsYouLabel,
  bucketMotion,
  shownRows,
  pinnedIds,
  records,
  getRowId,
  memory,
  restoreOffset,
  focusRequest,
  focusScope,
  filterBarShown = false,
  indexPending,
  deferRestore,
  onViewport,
  menuProtectedId,
  pinError,
  emptyContent,
  centerEmptyContent,
  notice,
  listProps,
  scrollbarClassName,
  fixedDone,
  onToggleFold,
}: CompactRoomVerticalBodyProps) {
  const { t } = useTranslation();
  const viewRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const passivePeek = usePassivePeek();

  useCompactScrollFallback(
    shownRows,
    viewRef,
    sectionOfRow,
    sectionRowKey,
    getRowId,
    onAnchorScroll,
    !restoreOffset
  );

  const requestKey = focusRequest && `${focusRequest.entryKey ?? ''} ${focusRequest.eventId}`;
  const mountRequestKeyRef = useRef(requestKey);
  const placing = useRef<string>(undefined);
  const asked = useRef<[key?: string, top?: number, input?: number]>([]);
  const pushed =
    focusRequest?.pushed &&
    requestKey !== mountRequestKeyRef.current &&
    isCompactFocusRequestOpen(memory, focusRequest);
  // One destination owns the window: the address while its card is in the shown order (one in a
  // folded section or outside the filter is not), else the card the keys go to.
  const address =
    !!pushed && groupDescriptors.some(({ rootIds }) => rootIds.includes(focusRequest.eventId));
  const blocks = useVirtualCompactList({
    groups: groupDescriptors,
    departingId,
    scrollRef: viewRef,
    contentRef,
    memory,
    roomId: scopeKey,
    keyScope: `${scopeKey}|${requestKey ?? ''}|${focusScope ?? ''}`,
    target: address ? focusRequest.eventId : undefined,
    protectedId: menuProtectedId,
    records,
    getRowId,
    indexPending,
    deferRestore,
    restoreOffset,
    peekTarget: focusRequest?.preview ? focusRequest.eventId : undefined,
  });
  const { hasRenderedCards, renderRow } = useCompactBodyCards({
    ...cards,
    visibleIds: blocks.liveIds,
  });

  const motionEnabled = !passive && !resolveOwnsMotion && shownRows.length <= MOST_ROWS_IN_MOTION;
  const offWindow = useMemo(() => {
    if (!motionEnabled || blocks.liveIds.length >= blocks.ids.length) return undefined;
    // Cards represented by a spacer are still in the list, not leaving it.
    const live = new Set(blocks.liveIds);
    return new Set(blocks.ids.filter((id) => !live.has(id)));
  }, [motionEnabled, blocks.ids, blocks.liveIds]);

  // Discovery changes mounts, not the logical order that drives motion.
  const listMotion = useListMotion(
    contentRef,
    motionEnabled ? `${filterBarShown}|${shownRows.join(',')}|${pinnedIds.join(',')}` : undefined,
    offWindow
  );

  // Replies can sort above the saved rows even if Back interrupts the forward
  // slide before Activity hides the overview.
  const placeList = useScrollAnchorMemory({
    memory,
    memoryKey: scopeKey,
    scrollRef: viewRef,
    contentRef,
    progress: blocks.progress,
    getRowId,
    ready: hasRenderedCards && blocks.placeReady,
    restoreOffset: blocks.restoreOffset,
    passive: variant === 'room' || onViewport ? passivePeek : undefined,
    onViewport: passive ? undefined : onViewport,
    viewportRevision: onViewport ? records : undefined,
  });

  // A link followed to the mounted list (a pin's) places its card once the card shows, as a mount
  // with that request does; the one the list mounted with had that mount. A replaced entry (a
  // thread beside the list closing) or a step back or forward leaves the list where it is.
  useLayoutEffect(() => {
    if (requestKey !== mountRequestKeyRef.current) mountRequestKeyRef.current = undefined;
    const view = viewRef.current;
    const now = [view?.scrollTop, blocks.progress.input] as const;
    if (address && asked.current[0] !== requestKey) asked.current = [requestKey, ...now];
    if (
      !focusRequest ||
      !(address ? blocks.targetReady : blocks.placeReady) ||
      !cards.singleRoom?.viewModelByRootRef.current.has(focusRequest.eventId)
    )
      return;
    // A newer address retires a Back that still waits; a reader whose input scrolled it stays.
    if (address) blocks.retireBack();
    const stayed = now.some((value, i) => value === asked.current[i + 1]);
    const place = pushed && view && stayed && compactFocusPlace(focusRequest, view);
    if (place && placing.current !== requestKey) {
      placing.current = requestKey;
      placeList(place);
    } else {
      placing.current = undefined;
      meetCompactFocusRequest(memory, focusRequest);
    }
  });

  const focusSnapshot = useCompactFocusRecovery({
    viewRef,
    ids: blocks.ids,
    idOf: blocks.idOf,
  });
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (onResolveViewportReady && view && blocks.isWindowReady())
      return onResolveViewportReady(view);
    return undefined;
  });

  // Network discovery and local placement are separate: offline still measures the saved window.
  const placingCheckpoint =
    onViewport &&
    !passive &&
    !deferRestore &&
    blocks.ids.length > 0 &&
    !indexPending &&
    !notice &&
    !emptyContent &&
    !pinError &&
    !blocks.progress.placed &&
    !blocks.placeReady;
  // Hide the measuring window without blocking scroll input on the viewport itself.
  const placingResolve = blocks.restoreOffset && !blocks.placeReady;

  return (
    <Box
      ref={viewRef}
      className={variant === 'room' ? css.View : css.ViewPage}
      data-compact-room-view={variant === 'room' ? 'true' : undefined}
      data-space-threads-list={variant === 'page' ? 'true' : undefined}
      // For e2e: the cards the list has, which is more than it mounts.
      data-compact-card-count={blocks.ids.length}
      data-cards-pending={!blocks.extentComplete || undefined}
      tabIndex={-1}
      style={{
        // Native anchoring would follow a surviving card when the staged card is removed above it.
        overflowAnchor: variant === 'room' && blocks.restoreOffset ? 'none' : undefined,
        opacity: placingCheckpoint || placingResolve ? 0 : undefined,
        pointerEvents: placingCheckpoint ? 'none' : undefined,
      }}
      inert={placingCheckpoint || undefined}
    >
      {focusSnapshot}
      <CompactCardList
        ref={contentRef}
        scrollRef={viewRef}
        liveIds={blocks.liveIds}
        className={centerEmptyContent ? css.CardsEmpty : undefined}
        {...listProps}
        inert={placingResolve || listProps?.inert}
      >
        {listMotion}
        {pinError && <PinFailedAlert />}
        {notice}
        {emptyContent ??
          renderCompactSections({
            groups: blocks.groups,
            quietStaleAction,
            bucketMotion,
            countPending,
            folded,
            fixedDone,
            emptyNeedsYouLabel,
            onToggle: onToggleFold,
            scrollRef: viewRef,
            renderCard: (id) => renderRow(id, viewRef),
            sectionCounts,
          })}
      </CompactCardList>
      {scrollbarClassName && (
        <InsetScrollbar
          scrollRef={viewRef}
          contentRef={contentRef}
          className={scrollbarClassName}
          label={t('threadNav.messages')}
          beforeEnd={blocks.extentComplete ? blocks.prepareEnd : undefined}
        />
      )}
    </Box>
  );
}
