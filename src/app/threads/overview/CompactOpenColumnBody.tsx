import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
  type VirtualItem,
  type Virtualizer,
} from '@tanstack/react-virtual';
import classNames from 'classnames';
import { Text } from 'folds';
import { tabbablesOf } from '../../lib/overlayFocus';
import { VirtualTile } from '../../ui/VirtualTile';
import { MOST_ROWS_IN_MOTION, useListMotion } from '../../ui/listMotion';
import type { ColumnViewport } from '../../ui/scrollAnchorMemory';
import { useCompactCardSwipeList } from './CompactCardSwipe';
import { SwipeList } from './CompactCardSwipe.css';
import { focusCompactCardAt, handleCardArrowKey, navigationIn } from './compactCardKeys';
import { compactFlickBuffer } from './compactFlickBuffer';
import { CompactStaleCleanupButton, type StaleCleanupAction } from './CompactStaleThreadsDivider';
import { CompactTimeBandDivider } from './CompactTimeBandDivider';
import type { CompactTimeBandId } from './compactTimeBands';
import type { CompactThreadSection, CompactThreadSectionId } from './compactThreadSections';
import { type CompactBodyCards, useCompactBodyCards } from './useCompactBodyCards';
import * as css from './CompactThreadColumns.css';

export type CompactColumnPosition = {
  top: number;
  measurements?: VirtualItem[];
  rem?: number;
  row?: ColumnViewport['panels'][number]['row'];
};
type CompleteCard = (card: HTMLElement) => void;
type ColumnCardRequest = {
  key: string;
  destination: CompleteCard | { offset: number; proportional?: true };
};
export type PlaceColumnCard = (key: string, complete: CompleteCard) => (() => void) | undefined;
export type CompactColumnPlacers = Set<PlaceColumnCard>;

export type CompactOpenColumnBodyProps = Pick<CompactBodyCards, 'renderCard' | 'singleRoom'> & {
  section: CompactThreadSection;
  count: number;
  emptyNeedsYouLabel?: string;
  bandBeforeId?: ReadonlyMap<string, CompactTimeBandId>;
  touchSwipeEnabled: boolean;
  positions?: Map<CompactThreadSectionId, CompactColumnPosition>;
  placers?: CompactColumnPlacers;
  onWindowLayout?: () => void;
  menuProtectedId?: string;
  quietStaleAction?: StaleCleanupAction;
};

const CARD = '[data-thread-root-id]';
// buildTimeBandBeforeIdMap emits each band only once in the column, regardless of its tile.
const timeBandMotionKey = (band: CompactTimeBandId) => `time-band:${band}`;
const SHORT_COLUMN_BUFFER_PX = 512;
const columnFlickRange = (range: Range, virtual: Virtualizer<HTMLDivElement, Element>) => {
  const height = virtual.scrollRect?.height ?? 0;
  const first = virtual.measurementsCache[range.startIndex];
  const last = virtual.measurementsCache[range.endIndex];
  if (height <= 0 || !first || !last) return defaultRangeExtractor(range);

  // Leave room for a 480px flick in 97ms on short columns. Two screens per side
  // cost too much across tall columns, so use one full screen once taller than the cap.
  const buffer = Math.max(height, Math.min(compactFlickBuffer(height), SHORT_COLUMN_BUFFER_PX));
  // Extend the usual row overscan only where the pixel buffer reaches farther.
  const start = Math.min(
    Math.max(0, range.startIndex - range.overscan),
    virtual.getVirtualItemForOffset(first.start - buffer)?.index ?? 0
  );
  const end = Math.max(
    Math.min(range.count - 1, range.endIndex + range.overscan),
    virtual.getVirtualItemForOffset(last.end + buffer)?.index ?? range.count - 1
  );
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
};
const rootRem = () => Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

/** Transfers native sequential focus to a card that is not mounted yet. */
function ColumnTabBoundary({ enter, end }: { enter: () => void; end?: boolean }) {
  // Native focus scrolls the sentinel too, so place the end sentinel at the actual end.
  const style = end ? { insetBlockEnd: 0 } : undefined;
  // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- A focus sentinel, not an additional control.
  return <span className={css.TabBoundary} style={style} tabIndex={0} onFocus={enter} />;
}
const cardTile = (body: HTMLElement | null, node: EventTarget | null) => {
  const tile = node instanceof Element ? node.closest<HTMLElement>(`.${css.CardTile}`) : null;
  return body?.contains(tile) ? tile : null;
};
const tileIndex = (body: HTMLElement | null, node: EventTarget | null) =>
  Number(cardTile(body, node)?.dataset.index ?? -1);

function ColumnCardWindow({
  singleRoom,
  renderCard,
  ids,
  bodyRef,
  children,
}: Required<Pick<CompactBodyCards, 'singleRoom'>> & {
  renderCard: CompactBodyCards['renderCard'];
  ids: string[];
  bodyRef: RefObject<HTMLDivElement | null>;
  children: (render: (id: string) => ReactNode) => ReactNode;
}) {
  const { renderRow } = useCompactBodyCards({ singleRoom, renderCard, visibleIds: ids });
  return children((id) => renderRow(id, bodyRef));
}

export function CompactOpenColumnBody({
  section: { id, rootIds },
  count,
  emptyNeedsYouLabel,
  bandBeforeId,
  touchSwipeEnabled,
  positions,
  placers,
  onWindowLayout,
  menuProtectedId,
  quietStaleAction,
  singleRoom,
  renderCard,
}: CompactOpenColumnBodyProps) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const extentRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ key: string; pointerId?: number }>(undefined);
  const request = useRef<ColumnCardRequest>(undefined);
  const [rem, setRem] = useState(rootRem);
  const hasCleanup = id === 'quiet' && !!quietStaleAction?.count;
  const first = Number(hasCleanup);
  const last = first + rootIds.length - 1;
  const ids = useMemo(
    () => new Map(rootIds.map((key, index) => [key, index + first])),
    [first, rootIds]
  );
  const offWindow = useMemo(() => {
    if (!bandBeforeId?.size) return ids;
    // Like cards, headings outside the mounted window still belong to the list.
    const bandKeys = new Set<string>();
    for (const [key, band] of bandBeforeId) {
      if (ids.has(key)) bandKeys.add(timeBandMotionKey(band));
    }
    return { has: (key: string) => ids.has(key) || bandKeys.has(key) };
  }, [bandBeforeId, ids]);
  const cardId = useCallback((index: number) => rootIds[index - first], [first, rootIds]);
  const getItemKey = useCallback((index: number) => cardId(index) ?? -1, [cardId]);
  // Mounted tiles still have the previous order's data-index while extracting the next window.
  const mountedCardId = useRef(cardId);
  useLayoutEffect(() => {
    mountedCardId.current = cardId;
  }, [cardId]);
  const previousIndices = useRef<number[]>([]);
  const saved = useRef(positions?.get(id));
  const scale = rem / 16;
  const padding = 8 * scale;
  const virtual: Virtualizer<HTMLDivElement, Element> = useVirtualizer({
    count: last + 1,
    getScrollElement: () => bodyRef.current,
    getItemKey,
    // The usual one-line card, not a height constraint. Keep estimates stable during scroll.
    estimateSize: (index) => {
      const key = cardId(index);
      return (key === undefined ? 28 : bandBeforeId?.has(key) ? 116 : 86) * scale;
    },
    measureElement: (node, entry) =>
      entry?.borderBoxSize[0]?.blockSize ?? node.getBoundingClientRect().height,
    gap: 4 * scale,
    paddingStart: padding,
    paddingEnd: padding,
    scrollPaddingStart: padding,
    scrollPaddingEnd: padding,
    overscan: 5,
    // Re-extract on renders from measurements, even if the visible indices did not change.
    rangeExtractor: (range) => {
      const indices = new Set(columnFlickRange(range, virtual));
      const body = bodyRef.current;
      const focusedKey = mountedCardId.current(
        tileIndex(body, body?.ownerDocument.activeElement ?? null)
      );
      for (const key of [menuProtectedId, gesture.current?.key, focusedKey]) {
        const index = key === undefined ? undefined : ids.get(key);
        if (index !== undefined) indices.add(index);
      }
      if (hasCleanup) indices.add(0);
      const sorted = [...indices].sort((a, b) => a - b);
      const previous = previousIndices.current;
      // Keep the same card-model inputs when measurements leave the window unchanged.
      if (sorted.length === previous.length && sorted.every((index, i) => index === previous[i]))
        return previous;
      previousIndices.current = sorted;
      return sorted;
    },
    initialOffset: saved.current?.top ?? 0,
    initialMeasurementsCache: saved.current?.rem === rem ? saved.current.measurements : undefined,
    // Follow the last screen as it is measured, but show new first cards when already at the top.
    anchorTo: bodyRef.current && bodyRef.current.scrollTop <= 0 ? 'start' : 'end',
    scrollEndThreshold: 2,
  });
  const changedTiles = useRef<Element[]>([]);
  const layoutPending = useRef(false);
  const measureTile = useCallback(
    (node: Element | null, hasBand = false) => {
      if (!node?.isConnected) return virtual.measureElement(node);
      const key = virtual.options.getItemKey(virtual.indexFromElement(node));
      if (virtual.elementsCache.get(key) === node) {
        changedTiles.current.push(node);
        return;
      }
      virtual.measureElement(node);
      // Native scrolling registers fresh tiles without measuring them synchronously.
      if (hasBand && virtual.isScrolling) changedTiles.current.push(node);
    },
    [virtual]
  );
  // Changing heading presence reattaches the ref, not the card or its virtual key.
  const measureTileWithBand = useCallback(
    (node: Element | null) => measureTile(node, true),
    [measureTile]
  );
  useLayoutEffect(() => {
    layoutPending.current = false;
    if (!changedTiles.current.length) return;
    // The adapter has now applied the structural anchor. In the ref, a native clamp
    // from the shrunken extent could be mistaken for an intervening scroll.
    const tiles = changedTiles.current.splice(0);
    const { options } = virtual;
    const { onChange } = options;
    // Apply the corrected positions and extent in another commit before paint.
    options.onChange = (instance) => {
      layoutPending.current = true;
      onChange(instance, false);
    };
    try {
      for (const node of tiles) {
        if (!node.isConnected) continue;
        // Refresh cached starts before comparing them with the offset an earlier resize moved.
        virtual.calculateRange();
        const index = virtual.indexFromElement(node);
        const size = options.measureElement(node, undefined, virtual);
        if (size !== virtual.measurementsCache[index]?.size) virtual.resizeItem(index, size);
      }
    } finally {
      options.onChange = onChange;
    }
  });
  useCompactCardSwipeList(bodyRef, { touch: touchSwipeEnabled });

  const remRef = useRef(rem);
  const zoomAnchor = useRef<{ key: string; offset: number } | 'end'>(undefined);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const reconcileZoom = () => {
      const next = rootRem();
      if (next === remRef.current) return;
      const top = body.scrollTop;
      const item = top > 0 ? virtual.getVirtualItemForOffset(top) : undefined;
      zoomAnchor.current =
        top > 0 && virtual.isAtEnd()
          ? 'end'
          : item?.size && typeof item.key === 'string'
            ? { key: item.key, offset: (item.start - top) / item.size }
            : undefined;
      remRef.current = next;
      virtual.measure();
      setRem(next);
    };
    const zoom = new MutationObserver(reconcileZoom);
    zoom.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
    reconcileZoom();
    const release = (event: Event) => {
      if (
        event.target === window ||
        event.type === 'dragend' ||
        ('pointerId' in event && event.pointerId === gesture.current?.pointerId)
      )
        gesture.current = undefined;
    };
    const releases = ['pointerup', 'pointercancel', 'dragend', 'blur'];
    releases.forEach((event) => window.addEventListener(event, release, true));
    return () => {
      zoom.disconnect();
      releases.forEach((event) => window.removeEventListener(event, release, true));
      if (virtual.options.count > 0) {
        positions?.set(id, {
          top: body.clientHeight ? body.scrollTop : (virtual.scrollOffset ?? 0),
          measurements: virtual.takeSnapshot(),
          rem: remRef.current,
        });
      }
    };
  }, [id, positions, virtual]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || Math.abs(body.scrollTop - (virtual.scrollOffset ?? 0)) <= 1) return;
    // Like navScrollMemory: a formerly tall column can clamp a warm or checkpoint offset.
    const frame = requestAnimationFrame(() => body.dispatchEvent(new Event('scroll')));
    return () => cancelAnimationFrame(frame);
  }, [virtual]);

  const findTile = useCallback(
    (index: number) =>
      bodyRef.current?.querySelector<HTMLElement>(`.${css.CardTile}[data-index="${index}"]`),
    []
  );
  const completeRequest = useCallback(() => {
    const pending = request.current;
    if (!pending) return;
    const index = ids.get(pending.key);
    const tile = index === undefined ? undefined : findTile(index);
    const body = bodyRef.current;
    const { destination } = pending;
    const card = typeof destination === 'function' ? tile?.querySelector<HTMLElement>(CARD) : null;
    if (index !== undefined && (!tile || !body?.clientHeight || (card ?? tile).closest('[inert]')))
      return;
    let scrollTop: number | undefined;
    if (tile && body && typeof destination !== 'function') {
      const item = virtual.getVirtualItems().find((item) => item.index === index);
      if (!item) return;
      const { top, height } = tile.getBoundingClientRect();
      const start = body.scrollTop + top - body.getBoundingClientRect().top;
      const offset = destination.offset * (destination.proportional ? height : 1);
      scrollTop = start - offset;
      // The model's sizes and inline styles can precede browser layout. Wait for
      // the measured row and, if needed, the grown scroll range to be usable.
      if (
        Math.abs(start - item.start) > 1 ||
        Math.abs(height - item.size) > 1 ||
        (scrollTop > body.scrollHeight - body.clientHeight + 1 &&
          virtual.getTotalSize() > body.scrollHeight + 1)
      )
        return;
    }
    request.current = undefined;
    virtual.cancelScroll();
    if (scrollTop !== undefined && body) body.scrollTop = scrollTop;
    else if (tile && typeof destination === 'function') {
      // A broken preview can leave the card's actions but no primary button.
      const control = card ?? tabbablesOf(tile.querySelector('[data-scroll-anchor]') ?? tile)[0];
      if (control) destination(control);
    }
  }, [findTile, ids, virtual]);
  const requestCard = useCallback(
    (key: string, destination: ColumnCardRequest['destination']) => {
      const index = ids.get(key);
      if (index === undefined) return undefined;
      const pending = { key, destination };
      request.current = pending;
      completeRequest();
      // Move the whole window so neighbouring cards are measured, not just the target tile.
      if (request.current === pending && !findTile(index))
        virtual.scrollToIndex(index, { align: 'center' });
      return () => {
        if (request.current !== pending) return;
        request.current = undefined;
        virtual.cancelScroll();
      };
    },
    [completeRequest, findTile, ids, virtual]
  );
  useLayoutEffect(() => {
    placers?.add(requestCard);
    return () => {
      placers?.delete(requestCard);
    };
  }, [placers, requestCard]);

  const items = virtual.getVirtualItems();
  const indexes = virtual.getVirtualIndexes();
  const visibleIds = useMemo(
    () => indexes.flatMap((index) => cardId(index) ?? []),
    [indexes, cardId]
  );
  useLayoutEffect(() => onWindowLayout?.(), [items, onWindowLayout, rootIds]);
  useLayoutEffect(completeRequest);
  useLayoutEffect(() => {
    const snapshot = saved.current;
    // Like navScrollMemory, use the saved position only for the first layout.
    saved.current = undefined;
    const zoom = zoomAnchor.current;
    zoomAnchor.current = undefined;
    if (zoom === 'end') virtual.scrollToEnd();
    else if (zoom) requestCard(zoom.key, { offset: zoom.offset, proportional: true });
    else if (snapshot?.row) {
      const key = cardId(first + snapshot.row.index);
      if (key) requestCard(key, { offset: snapshot.row.offset });
    }
  }, [cardId, first, rem, requestCard, virtual]);

  const listMotion = useListMotion(
    extentRef,
    rootIds.length <= MOST_ROWS_IN_MOTION ? rootIds.join(',') : undefined,
    offWindow,
    true,
    layoutPending
  );

  const focusIndex = (index: number, reverse = false) => {
    const key = cardId(index);
    const target = reverse ? 'last' : undefined;
    if (key && !navigationIn(bodyRef.current)?.focus(key, target))
      requestCard(key, (card) => focusCompactCardAt(card, target, true));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') {
      handleCardArrowKey(event);
      return;
    }
    // Safari also traverses controls with Option+Tab and Option+Shift+Tab.
    if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
    const { target } = event;
    const tile = cardTile(event.currentTarget, target);
    if (!tile) return;
    const next = Number(tile.dataset.index) + (event.shiftKey ? -1 : 1);
    if (next < first || next > last || findTile(next)) return;
    const controls = tabbablesOf(tile);
    if (target !== (event.shiftKey ? controls[0] : controls.at(-1))) return;
    event.preventDefault();
    focusIndex(next, event.shiftKey);
  };

  const tile = (item: VirtualItem, render: (key: string) => ReactNode) => {
    const key = cardId(item.index);
    const band = key && bandBeforeId?.get(key);
    return (
      <VirtualTile
        key={item.key}
        virtualItem={item}
        className={css.CardTile}
        ref={band ? measureTileWithBand : measureTile}
      >
        {band && <CompactTimeBandDivider band={band} motionRow={timeBandMotionKey(band)} />}
        {key !== undefined
          ? render(key)
          : quietStaleAction && (
              <CompactStaleCleanupButton action={quietStaleAction} trigger="quiet-column" />
            )}
      </VirtualTile>
    );
  };
  const cleanup = hasCleanup && items[0]?.index === 0 ? items[0] : undefined;
  const cardItems = cleanup ? items.slice(1) : items;
  const boundary = (index: number, mounted: VirtualItem | undefined, end = false) =>
    last >= first &&
    mounted?.index !== index && (
      <ColumnTabBoundary end={end} enter={() => focusIndex(index, end)} />
    );
  const tiles = (render: (key: string) => ReactNode) => (
    <>
      {cleanup && tile(cleanup, render)}
      {boundary(first, cardItems[0])}
      {cardItems.map((item) => tile(item, render))}
      {boundary(last, cardItems.at(-1), true)}
    </>
  );
  return (
    <div
      ref={bodyRef}
      className={classNames(touchSwipeEnabled && SwipeList, css.ColumnBody)}
      data-allow-body-swipe={touchSwipeEnabled ? '' : undefined}
      data-compact-column-body={id}
      data-first-card-index={first}
      onKeyDown={onKeyDown}
      onPointerDownCapture={(event) => {
        if (!event.isPrimary) return;
        const key = cardId(tileIndex(bodyRef.current, event.target));
        gesture.current = key === undefined ? undefined : { key, pointerId: event.pointerId };
      }}
      onDragStartCapture={(event) => {
        const key = cardId(tileIndex(bodyRef.current, event.target));
        gesture.current = key === undefined ? undefined : { key };
      }}
    >
      {id === 'needsYou' && last < 0 && count === 0 && emptyNeedsYouLabel && (
        <Text
          as="p"
          size="T200"
          priority="300"
          className={css.EmptyColumnMessage}
          data-compact-column-empty="needsYou"
        >
          {emptyNeedsYouLabel}
        </Text>
      )}
      <div ref={extentRef} className={css.ColumnExtent} style={{ height: virtual.getTotalSize() }}>
        {listMotion}
        {singleRoom ? (
          <ColumnCardWindow
            singleRoom={singleRoom}
            renderCard={renderCard}
            ids={visibleIds}
            bodyRef={bodyRef}
          >
            {tiles}
          </ColumnCardWindow>
        ) : (
          tiles((key) => renderCard(key, bodyRef))
        )}
      </div>
    </div>
  );
}
