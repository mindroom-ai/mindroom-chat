import type { VirtualItem } from '@tanstack/react-virtual';
import { isScrollNearBottom } from '../event-store/timeline/timelineScrollUtils';

type VirtualItemKey = VirtualItem['key'];
type RowMeasurement = Pick<VirtualItem, 'key' | 'index' | 'start' | 'end' | 'size'>;
type ScrollGeometry = Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>;

// The browser can round a fractional layout position when it reports the top edge.
export const TOP_EDGE_TOLERANCE_PX = 2;
export const widthChangedFrom = (previous: number, next: number) =>
  previous > 0 && next > 0 && previous !== next;
export const bottomOffset = ({ scrollHeight, clientHeight }: Omit<ScrollGeometry, 'scrollTop'>) =>
  Math.max(0, scrollHeight - clientHeight);

type VirtualizerInternals = {
  getMeasurements?: () => VirtualItem[];
  pendingMin?: number | null;
  itemSizeCacheVersion?: number;
  _holdOffset?: number;
  _canWriteScroll?: () => boolean;
  applyScrollAdjustment?: (delta: number) => boolean;
  pendingScrollAnchor?: unknown;
  scrollState?: { phase?: string } | null;
  notify?: (sync: boolean) => void;
};

export const asInternals = (virtualizer: unknown): VirtualizerInternals | undefined =>
  (virtualizer as VirtualizerInternals | null | undefined) ?? undefined;

export const hasSmoothScroll = (virtualizer: unknown) =>
  asInternals(virtualizer)?.scrollState?.phase?.startsWith('smooth');

export const readVirtualizerHoldOffset = (virtualizer: unknown): number =>
  asInternals(virtualizer)?._holdOffset ?? 0;

export type PendingClickAnchor = {
  element: Element;
  rowKey: VirtualItemKey;
  rowIndex: number;
  viewportY: number;
  scrollTop: number;
  scrollHeight: number;
};

export const isPendingClickAnchorValid = (
  anchor: PendingClickAnchor | undefined,
  { scrollTop, scrollHeight, clientHeight }: ScrollGeometry
): anchor is PendingClickAnchor =>
  !!anchor?.element.isConnected &&
  Math.abs(anchor.scrollTop - scrollTop) <= 1 &&
  Math.abs(anchor.scrollHeight - scrollHeight) <= 1 &&
  anchor.viewportY >= 0 &&
  anchor.viewportY <= clientHeight;

export type WidthReflowSession =
  | { kind: 'live-end'; settled: boolean }
  | { kind: 'start'; settled: boolean }
  | {
      kind: 'row';
      key: VirtualItemKey;
      index: number;
      fraction: number;
      anchorY: number;
      element?: Element;
      settled: boolean;
    };

export const pinsTop = (session: WidthReflowSession | undefined, latestAtTop: boolean) =>
  session?.kind === 'start' || (session?.kind === 'live-end' && latestAtTop);

const clampFraction = (value: number): number => Math.min(1, Math.max(0, value));

/** Find the first nonempty row reaching past the anchor line, without rebuilding the cache. */
export function findMeasurementAtOffset(
  measurements: readonly RowMeasurement[],
  offset: number
): RowMeasurement | undefined {
  let low = 0;
  let high = measurements.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (measurements[mid]!.end <= offset) low = mid + 1;
    else high = mid;
  }
  while (low < measurements.length && measurements[low]!.size <= 0) low += 1;
  return measurements[low];
}

const findRow = (measurements: readonly RowMeasurement[], key: VirtualItemKey, index: number) => {
  const indexed = measurements[index];
  return indexed?.key === key ? indexed : measurements.find((item) => item.key === key);
};

export function captureWidthReflowSession({
  measurements,
  pendingClickAnchor,
  latestAtTop,
  scrollTop,
  holdOffset = 0,
  scrollHeight,
  clientHeight,
  wasNearBottom = isScrollNearBottom({ scrollTop, scrollHeight, clientHeight }),
  wasScrollable = scrollHeight > clientHeight,
  listTop,
  topInset,
}: ScrollGeometry & {
  measurements: readonly RowMeasurement[];
  pendingClickAnchor?: PendingClickAnchor;
  holdOffset?: number;
  wasNearBottom?: boolean;
  wasScrollable?: boolean;
  latestAtTop: boolean;
  listTop: number;
  topInset: number;
}): WidthReflowSession | undefined {
  const row = (
    { key, index }: RowMeasurement,
    fraction: number,
    anchorY: number,
    element?: Element
  ) => ({ kind: 'row', key, index, fraction, anchorY, element, settled: false }) as const;
  const logicalTop = scrollTop + holdOffset;
  if (isPendingClickAnchorValid(pendingClickAnchor, { scrollTop, scrollHeight, clientHeight })) {
    const { element, rowKey, rowIndex, viewportY } = pendingClickAnchor;
    const item = findRow(measurements, rowKey, rowIndex) ?? measurements[rowIndex];
    if (item) {
      const within = logicalTop + viewportY - listTop - item.start;
      return row(item, item.size > 0 ? clampFraction(within / item.size) : 0, viewportY, element);
    }
  }
  // On a short scrollable list, zero is the start even inside the bottom-follow threshold.
  const atLiveEnd = latestAtTop
    ? scrollTop <= 1
    : wasNearBottom && (scrollTop > 0 || !wasScrollable);
  if (atLiveEnd) return { kind: 'live-end', settled: false };
  if (scrollTop <= 0) return { kind: 'start', settled: false };
  const line = logicalTop + topInset - listTop;
  const first = findMeasurementAtOffset(measurements, line);
  if (!first) return undefined;
  const atStart = (item: RowMeasurement) => row(item, 0, listTop + item.start - logicalTop);
  // A row starting just above the line is still the boundary the reader is looking at.
  if (first.start >= line - TOP_EDGE_TOLERANCE_PX) return atStart(first);
  const next = findMeasurementAtOffset(measurements, first.end);
  if (next && next.start - line < Math.max(1, clientHeight - topInset) / 2) return atStart(next);
  return row(first, clampFraction((line - first.start) / first.size), topInset);
}

export function solveWidthReflowOffset(
  session: Extract<WidthReflowSession, { kind: 'row' }>,
  measurements: readonly RowMeasurement[],
  listTop: number
): number | undefined {
  const item = findRow(measurements, session.key, session.index);
  return item && Math.max(0, listTop + item.start + session.fraction * item.size - session.anchorY);
}

export function evictOffscreenItemSizes(
  itemSizeCache: Map<VirtualItemKey, number>,
  elementsCache: ReadonlyMap<VirtualItemKey, Element>
): number {
  const before = itemSizeCache.size;
  for (const key of itemSizeCache.keys()) {
    if (!elementsCache.has(key)) itemSizeCache.delete(key);
  }
  return before - itemSizeCache.size;
}
