import type { VirtualItem } from '@tanstack/react-virtual';
import { isScrollNearBottom } from '../event-store/timeline/timelineScrollUtils';

type VirtualItemKey = VirtualItem['key'];
type RowMeasurement = Pick<VirtualItem, 'key' | 'index' | 'start' | 'end' | 'size'>;

export type PendingClickAnchor = {
  element: Element;
  rowKey: VirtualItemKey;
  rowIndex: number;
  viewportY: number;
};

export type WidthReflowSession =
  | { kind: 'live-end'; settled: boolean }
  | {
      kind: 'row';
      key: VirtualItemKey;
      index: number;
      fraction: number;
      anchorY: number;
      element?: Element;
      settled: boolean;
    };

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
  listTop,
  topInset,
}: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'> & {
  measurements: readonly RowMeasurement[];
  pendingClickAnchor?: PendingClickAnchor;
  holdOffset?: number;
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
  if (pendingClickAnchor?.element.isConnected) {
    const { element, rowKey, rowIndex, viewportY } = pendingClickAnchor;
    const item = findRow(measurements, rowKey, rowIndex) ?? measurements[rowIndex];
    if (item && viewportY >= 0 && viewportY <= clientHeight) {
      const within = logicalTop + viewportY - listTop - item.start;
      return row(item, item.size > 0 ? clampFraction(within / item.size) : 0, viewportY, element);
    }
  }
  if (
    latestAtTop ? scrollTop <= 1 : isScrollNearBottom({ scrollTop, scrollHeight, clientHeight })
  ) {
    return { kind: 'live-end', settled: false };
  }
  const line = logicalTop + topInset - listTop;
  const first = findMeasurementAtOffset(measurements, line);
  if (!first) return undefined;
  const atStart = (item: RowMeasurement) => row(item, 0, listTop + item.start - logicalTop);
  // A row starting just above the line is still the boundary the reader is looking at.
  if (first.start >= line - 4 || (first.index === 0 && scrollTop <= 0)) return atStart(first);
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
