import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import { flushSync } from 'react-dom';

/**
 * Single typed boundary around private and patched `@tanstack/virtual-core` instance fields.
 * Typed patch options (such as `anchorSkipLeading`) are part of the public `useVirtualizer`
 * options contract and stay directly at `useVirtualizer` call sites without an options wrapper.
 */

export type VirtualizerResizeBatch = { notify?: boolean; sync: boolean };

type VirtualizerInternals = {
  getMeasurements?: () => VirtualItem[];
  pendingMin?: number | null;
  itemSizeCacheVersion?: number;
  _holdOffset?: number;
  _rangeRevision?: number;
  _iosGesture?: { touchEnd: () => void };
  _externalScrollHold?: boolean;
  _canWriteScroll?: () => boolean;
  _awaitingCommandReadBack?: () => boolean;
  _liveClassificationOffset?: () => number | null;
  _unseenLiveOffset?: () => number | null;
  _measureElement?: (row: Element, index: number) => void;
  applyScrollAdjustment?: (delta: number) => boolean;
  pendingScrollAnchor?: { kind: 'anchor'; delta: number } | { kind: 'follow' } | null;
  pendingWrite?: { target: number; lowMaxes?: number[] } | null;
  scrollState?: { phase?: string; toEnd?: boolean } | null;
  notify?: (sync: boolean) => void;
  _resizeBatch?: VirtualizerResizeBatch | null;
  _wheelTimer?: number | null;
  observer?: { observe: (el: Element) => void; unobserve: (el: Element) => void };
  _noteClampMax?: () => void;
  _clampedAdjustment?: { target: number; maxAtWrite: number } | null;
  _flushHoldIfReady?: (sync: boolean) => void;
  _retryClampedAdjustment?: () => void;
  shouldMeasureDuringScroll?: (index: number) => boolean;
};

const readInternals = (virtualizer: unknown): VirtualizerInternals | undefined =>
  (virtualizer as VirtualizerInternals | null | undefined) ?? undefined;

export const readVirtualizerHoldOffset = (virtualizer: unknown): number =>
  readInternals(virtualizer)?._holdOffset ?? 0;

export const canWriteScroll = (virtualizer: unknown): boolean =>
  readInternals(virtualizer)?._canWriteScroll?.() !== false;

/** True across all smooth scroll phases (`smooth`, `smoothLanded`, `smoothFinishing`). */
export const hasAnySmoothScrollPhase = (virtualizer: unknown): boolean =>
  Boolean(readInternals(virtualizer)?.scrollState?.phase?.startsWith('smooth'));

/** True only during active smooth flight (`phase === 'smooth'`), matching hold-flush guards. */
export const isActiveSmoothScroll = (virtualizer: unknown): boolean =>
  readInternals(virtualizer)?.scrollState?.phase === 'smooth';

export const isProgrammaticTargetScroll = (virtualizer: unknown): boolean => {
  const state = readInternals(virtualizer)?.scrollState;
  return Boolean(state && !state.toEnd);
};

export const isAwaitingVirtualizerEndReadback = (virtualizer: unknown): boolean => {
  const internal = readInternals(virtualizer);
  return Boolean(internal?.scrollState?.toEnd && internal._awaitingCommandReadBack?.());
};

export const hasPendingVirtualizerAnchor = (virtualizer: unknown): boolean =>
  Boolean(readInternals(virtualizer)?.pendingScrollAnchor);

export const setPendingVirtualizerAnchor = (
  virtualizer: unknown,
  anchor: { kind: 'anchor'; delta: number }
): void => {
  const internal = readInternals(virtualizer);
  if (!internal) return;
  internal._clampedAdjustment = null;
  internal.pendingScrollAnchor = anchor;
};

/** Keep a mount measurement in the queued anchor when the shorter DOM has already clamped. */
export const adjustPendingAnchorAtNativeClamp = (
  virtualizer: Pick<Virtualizer<HTMLDivElement, Element>, 'scrollElement' | 'scrollOffset'>,
  delta: number
): boolean => {
  const anchor = readInternals(virtualizer)?.pendingScrollAnchor;
  const { scrollElement, scrollOffset } = virtualizer;
  if (anchor?.kind !== 'anchor' || !scrollElement || scrollOffset === null) return false;
  const max = scrollElement.scrollHeight - scrollElement.clientHeight;
  if (Math.abs(scrollElement.scrollTop - max) >= 1 || max >= scrollOffset - anchor.delta)
    return false;
  // The new max already reflects the structural shrink. Treating it as unseen reader motion
  // would add the pending negative delta a second time. Let the queued anchor write both changes.
  virtualizer.scrollOffset = scrollOffset + delta;
  anchor.delta += delta;
  return true;
};

export const clearPendingVirtualizerAnchor = (virtualizer: unknown): void => {
  const internal = readInternals(virtualizer);
  if (internal) internal.pendingScrollAnchor = null;
};

/**
 * Wheel holds release before explicit commands, but touch and overscroll holds can survive
 * even `cancelScroll()`. Clear those on jumps and pins so quiescence cannot shift the target.
 */
export const clearVirtualizerHoldOffset = (virtualizer: {
  cancelScroll?: () => void;
  scrollElement?: { scrollTop: number } | null;
  scrollOffset?: number | null;
}): void => {
  const internal = readInternals(virtualizer);
  if (!internal) return;
  if (internal._externalScrollHold) internal._externalScrollHold = false;
  if (!internal._holdOffset) return;
  // Read first: on iOS this can add to the hold.
  const scrollTop = virtualizer.scrollElement?.scrollTop;
  internal._holdOffset = 0;
  if (scrollTop !== undefined) virtualizer.scrollOffset = scrollTop;
  internal.notify?.(false);
};

/**
 * Holds `px` that the scroller lost: the rows stay where they were drawn, and the position is
 * written when scrolling ends. The next render or scroll event draws it.
 * Without a touch in progress iOS is still finishing an earlier flick, so wait for that as well.
 */
export const holdVirtualizerOffset = (virtualizer: unknown, px: number): void => {
  const internal = readInternals(virtualizer);
  if (!internal) return;
  internal._holdOffset = (internal._holdOffset ?? 0) + px;
  internal._rangeRevision = (internal._rangeRevision ?? 0) + 1;
  if (internal._canWriteScroll?.()) internal._iosGesture?.touchEnd();
};

export const readLiveClassificationOffset = (virtualizer: unknown): number | null | undefined =>
  readInternals(virtualizer)?._liveClassificationOffset?.();

/** The landed offset of a core write that has not received its scroll event yet. */
export const readPendingVirtualizerLanding = (virtualizer: unknown, top: number) => {
  const write = readInternals(virtualizer)?.pendingWrite;
  // An outstanding write alone is not evidence: native movement can beat its event.
  if (
    write &&
    (Math.abs(write.target - top) < 1 || write.lowMaxes?.some((max) => Math.abs(max - top) < 1.5))
  )
    return top;
  return undefined;
};

export const readUnseenLiveOffset = (virtualizer: unknown): number | null | undefined =>
  readInternals(virtualizer)?._unseenLiveOffset?.();

export const measureVirtualizerElement = (
  virtualizer: unknown,
  row: Element,
  index: number
): void => {
  readInternals(virtualizer)?._measureElement?.(row, index);
};

/**
 * Applies a scroll delta through patched virtual-core, writing immediately when allowed or banking
 * it into `_holdOffset` during a wheel/gesture hold (returning `true` in both cases, or `false` if
 * rejected). Returns `undefined` when the virtualizer lacks `applyScrollAdjustment` (for example a
 * minimal test double), signaling callers to fall back to direct `scrollTop` writes.
 */
export const applyVirtualizerScrollAdjustment = (
  virtualizer: unknown,
  delta: number
): boolean | undefined => {
  const apply = readInternals(virtualizer)?.applyScrollAdjustment;
  return typeof apply === 'function' ? apply.call(virtualizer, delta) : undefined;
};

export const readItemSizeCacheVersion = (virtualizer: unknown): number =>
  readInternals(virtualizer)?.itemSizeCacheVersion ?? 0;

export const markItemSizeCacheInvalidated = (virtualizer: unknown): void => {
  const internal = readInternals(virtualizer);
  if (!internal) return;
  internal.pendingMin = 0;
  internal.itemSizeCacheVersion = (internal.itemSizeCacheVersion ?? 0) + 1;
};

export const readVirtualizerMeasurements = (
  virtualizer: Pick<Virtualizer<HTMLDivElement, Element>, 'measurementsCache'>
): VirtualItem[] =>
  readInternals(virtualizer)?.getMeasurements?.() ?? virtualizer.measurementsCache;

export const readVirtualizerClampedDeficit = (virtualizer: unknown): number => {
  const clamp = readInternals(virtualizer)?._clampedAdjustment;
  if (
    !clamp ||
    readVirtualizerHoldOffset(virtualizer) !== 0 ||
    hasPendingVirtualizerAnchor(virtualizer) ||
    !canWriteScroll(virtualizer)
  ) {
    return 0;
  }
  return Math.max(0, Math.ceil(clamp.target - clamp.maxAtWrite));
};

export const retryVirtualizerClampedAdjustment = (virtualizer: unknown): void => {
  readInternals(virtualizer)?._retryClampedAdjustment?.();
};

export const shouldMeasureVirtualizerIndex = (virtualizer: unknown, index: number): boolean =>
  readInternals(virtualizer)?.shouldMeasureDuringScroll?.(index) !== false;

export const flushVirtualizerResizeBatch = (
  virtualizer: unknown,
  batch: VirtualizerResizeBatch,
  flush: boolean
): void => {
  const internal = readInternals(virtualizer);
  const notify = internal?.notify;
  if (!internal || !batch.notify || typeof notify !== 'function') return;
  if (flush && !batch.sync) flushSync(() => notify.call(virtualizer, false));
  else notify.call(virtualizer, batch.sync);
  internal._noteClampMax?.();
  internal._flushHoldIfReady?.(true);
  internal._retryClampedAdjustment?.();
};

/** Coalesce a measurement pass without changing its caller's before-paint policy. */
export const batchVirtualizerResize = (
  virtualizer: unknown,
  resize: () => void,
  flush = false,
  batch: VirtualizerResizeBatch = { sync: false }
): void => {
  const internal = readInternals(virtualizer);
  if (!internal || typeof internal.notify !== 'function' || internal._resizeBatch) {
    if (flush) flushSync(resize);
    else resize();
    return;
  }
  internal._resizeBatch = batch;
  try {
    resize();
  } finally {
    internal._resizeBatch = null;
    flushVirtualizerResizeBatch(virtualizer, batch, flush);
  }
};

/**
 * Capture notifications raised during synchronous ref measurement into a shared batch so the
 * caller can flush all newly attached rows together before paint.
 */
export const deferVirtualizerResizeBatch = (
  virtualizer: unknown,
  batch: VirtualizerResizeBatch,
  run: () => void,
  onPendingNotify: () => void
): void => {
  const internal = readInternals(virtualizer);
  if (!internal || typeof internal.notify !== 'function' || internal._resizeBatch) {
    run();
    return;
  }
  internal._resizeBatch = batch;
  try {
    run();
  } finally {
    internal._resizeBatch = null;
    if (batch.notify) onPendingNotify();
  }
};

/**
 * During a live wheel gesture or held prepend, register a mounted row with `elementsCache` and
 * `ResizeObserver` without triggering an unbatched synchronous `resizeItem`.
 */
export const registerHeldRowElement = <T extends Element>(
  virtualizer: Pick<Virtualizer<HTMLDivElement, T>, 'elementsCache'>,
  key: VirtualItem['key'],
  node: T
): boolean => {
  const internal = readInternals(virtualizer);
  if (!internal?.observer || (!internal._holdOffset && internal._wheelTimer == null)) return false;
  const prevNode = virtualizer.elementsCache.get(key);
  if (prevNode !== node) {
    if (prevNode) internal.observer.unobserve(prevNode);
    internal.observer.observe(node);
    virtualizer.elementsCache.set(key, node);
  }
  return true;
};
