import type { Virtualizer } from '@tanstack/react-virtual';
import {
  batchVirtualizerResize,
  deferVirtualizerResizeBatch,
  flushVirtualizerResizeBatch,
  isProgrammaticTargetScroll,
  registerHeldRowElement,
  shouldMeasureVirtualizerIndex,
  type VirtualizerResizeBatch,
} from './virtualizerPort';

/**
 * Pass attached rows to `measure` immediately; scan detached nodes once after
 * React removes them.
 */
export const createBatchedMeasurementRef = <T extends Element>(
  measure: (node: T | null) => void
) => {
  let cleanupQueued = false;
  return (node: T | null) => {
    if (node !== null) {
      measure(node);
      return;
    }
    // virtual-core's null ref scans every cached element. React detaches refs
    // before DOM deletion, so per-row scans are both repeated and premature.
    if (cleanupQueued) return;
    cleanupQueued = true;
    queueMicrotask(() => {
      cleanupQueued = false;
      measure(null);
    });
  };
};

/**
 * Gives the mounted rows the height they have in the layout of now, the size virtual-core's row
 * observer measures from its entry, so that observer's report of the same pass changes nothing.
 * During a smooth scroll virtual-core owns, only the rows its own observer measures then, those
 * near the scroll's target: the new size of a row far from it must not move the target.
 * `beforeRow` runs before each row takes its size.
 */
export const measureMountedRows = <T extends Element>(
  virtualizer: Pick<Virtualizer<Element, T>, 'elementsCache' | 'indexFromElement' | 'resizeItem'>,
  beforeRow: () => void
): void => {
  const measurements: [number, number][] = [];
  virtualizer.elementsCache.forEach((row) => {
    const index = virtualizer.indexFromElement(row);
    if (!row.isConnected || !shouldMeasureVirtualizerIndex(virtualizer, index)) return;
    measurements.push([index, Math.round(row.getBoundingClientRect().height)]);
  });
  if (measurements.length === 0) return;
  measurements.sort(([left], [right]) => left - right);
  batchVirtualizerResize(virtualizer, () => {
    measurements.forEach(([index, size]) => {
      beforeRow();
      virtualizer.resizeItem(index, size);
    });
  });
};

/**
 * virtual-core measures an attached row at rest or during a programmatic
 * scroll. During a reader's scroll it waits for ResizeObserver, whose update
 * renders after the browser has painted, so a row taller than its estimate is
 * drawn over the next row.
 *
 * Rows attached during a scroll are measured in a microtask instead: after
 * React has flushed the synchronous updates their own mount queued (a
 * first-pass collapse check, for example), but before the browser paints.
 * The synchronous flush commits the corrected offsets in that same paint.
 *
 * A new row attached at rest is read again in that microtask. virtual-core
 * measures it in the ref, before those updates, and returns that cached size
 * for every later mount, so a row that unmounts before ResizeObserver reports
 * it would keep its first-pass height.
 */
export const createScrollMountMeasurement = <T extends Element>(
  virtualizer: Virtualizer<HTMLDivElement, T>
) => {
  const attached = new Set<T>();
  let pending: VirtualizerResizeBatch = { sync: false };
  let queued = false;
  // virtual-core's default measurement without its cached-size shortcut.
  const readSize = (node: T) => {
    const element = node as unknown as HTMLElement;
    return virtualizer.options.horizontal ? element.offsetWidth : element.offsetHeight;
  };
  const measureAttached = () => {
    queued = false;
    const nodes = Array.from(attached);
    attached.clear();
    const batch = pending;
    pending = { sync: false };
    if (virtualizer.scrollElement === null) return;
    // A programmatic scroll started by the same commit owns measurement now.
    if (isProgrammaticTargetScroll(virtualizer)) {
      flushVirtualizerResizeBatch(virtualizer, batch, true);
      return;
    }
    // Read every mounted row's size before writing into virtual-core so layout reads
    // never interleave with scroll adjustments or synchronous re-renders.
    const measurements: [index: number, size: number, hasBox: boolean][] = [];
    nodes.forEach((node) => {
      if (!node.isConnected) return;
      const index = virtualizer.indexFromElement(node);
      if (index < 0 || index >= virtualizer.options.count) return;
      const size = readSize(node);
      const hasBox =
        size > 0 || (typeof node.getClientRects === 'function' && node.getClientRects().length > 0);
      measurements.push([index, size, hasBox]);
    });
    if (measurements.length === 0 && !batch.notify) return;
    batchVirtualizerResize(
      virtualizer,
      () =>
        measurements.forEach(([index, size, hasBox]) => {
          const key = virtualizer.options.getItemKey(index);
          virtualizer.resizeItem(index, size);
          // Equal sizes need no layout update, but the ledger must know this was a real row.
          if (
            hasBox &&
            !virtualizer.options.useCachedMeasurements &&
            !virtualizer.itemSizeCache.has(key)
          )
            virtualizer.itemSizeCache.set(key, size);
        }),
      true,
      batch
    );
  };
  const flushAttached = () => {
    if (queued) measureAttached();
  };
  const queueMeasurement = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(flushAttached);
  };
  const measureInRef = (node: T) => {
    // Keep registration and the initial size synchronous, but never force another
    // commit from each ref when smaller rows expose more unmeasured rows.
    // Core uses sync to refresh positions after an earlier scroll adjustment in this pass.
    deferVirtualizerResizeBatch(
      virtualizer,
      pending,
      () => virtualizer.measureElement(node),
      queueMeasurement
    );
  };
  const measure = (node: T | null) => {
    if (!node) return virtualizer.measureElement(node);
    if (isProgrammaticTargetScroll(virtualizer)) return measureInRef(node);
    // A remounted row keeps its cached size without forcing layout;
    // ResizeObserver reports any later change.
    const index = virtualizer.indexFromElement(node);
    const key =
      index >= 0 && index < virtualizer.options.count
        ? virtualizer.options.getItemKey(index)
        : undefined;
    if (key === undefined || virtualizer.itemSizeCache.has(key)) return measureInRef(node);
    // Queue this before a synchronous resize requests its own before-paint render.
    queueMeasurement();
    attached.add(node);
    // During a live wheel gesture or held prepend, isScrolling can time out to false while
    // scrollTop sits at 0. Register with elementsCache and ResizeObserver without an unbatched
    // synchronous resizeItem per row so measureAttached measures all new rows once in _resizeBatch.
    // At rest (and during scrollToEnd), let virtual-core measure synchronously in the ref so
    // opening pins and layout effects see measured heights before the microtask runs.
    if (!registerHeldRowElement(virtualizer, key, node)) {
      measureInRef(node);
    }
  };
  // A scroll that admits rows inside an RO hold can drain the same batch after its DOM commit.
  return Object.assign(measure, { flushAttached });
};
