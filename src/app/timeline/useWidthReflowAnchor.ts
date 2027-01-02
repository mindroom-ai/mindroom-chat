import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { ReactVirtualizer } from '@tanstack/react-virtual';
import { isDisclosureRevealActive } from '../ui/disclosureReveal';
import type { BottomFollowOwner } from './bottomFollowOwner';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { onNextFrame } from '../lib/nextPaint';
import { readTopInset } from '../ui/styles/threadHeaderInset';
import { READER_INTENT_EVENTS, SCROLL_QUIESCENCE_IDLE_MS } from './scrollQuiescence';
import {
  applyVirtualizerScrollAdjustment,
  canWriteScroll,
  clearPendingVirtualizerAnchor,
  hasAnySmoothScrollPhase,
  markItemSizeCacheInvalidated,
  readVirtualizerHoldOffset,
  readVirtualizerMeasurements,
} from './virtualizerPort';
import {
  bottomOffset,
  captureWidthReflowSession,
  COLLAPSED_MESSAGE_SELECTOR,
  evictOffscreenItemSizes,
  findVisibleBlockInRow,
  findWidthReflowRow,
  isPendingClickAnchorValid,
  measureUnshiftedListLayout,
  pinsTop,
  solveWidthReflowElementOffset,
  solveWidthReflowOffset,
  TOP_EDGE_TOLERANCE_PX,
  widthChangedFrom,
  type PendingClickAnchor,
  type VisibleBlockAnchor,
  type WidthReflowSession,
} from './widthReflowAnchor';

/** Shared by the width anchor and footer, whichever sees the resize first. */
export type WidthReflowControl = {
  isActive?: () => boolean;
  ownsHeldOffset?: () => boolean;
  reset?: () => void;
  onViewportResize?: (rewrapped: boolean, topGrowth: number) => boolean | undefined;
  noteWrite?: (scrollTop: number) => void;
  noteThreadOpeningPin?: () => void;
  readWasNearBottom?: () => boolean;
  onSettled?: (clickOwned: boolean) => void;
};

type TimelineVirtualizer = ReactVirtualizer<HTMLDivElement, Element>;
type OnClampedWrite = (top: number, scrollEl: HTMLDivElement, inner: HTMLDivElement) => boolean;
type Options = {
  virtualizerRef: RefObject<TimelineVirtualizer>;
  virtualInnerRef: RefObject<HTMLDivElement | null>;
  getScrollElement: () => HTMLDivElement | null;
  latestAtTop: boolean;
  resettingView: boolean;
  threadViewport?: boolean;
  widthReflowRef?: RefObject<WidthReflowControl>;
  requestCommit: () => void;
  bottomFollow?: BottomFollowOwner;
};

const SCROLL_READBACK_TOLERANCE_PX = 1.5;

const needsHeldReflowAdjustment = (
  scroll: HTMLElement,
  scrollTop: number,
  delta: number,
  distanceToEnd: number,
  held: number,
  clampReadback = 0
) => {
  const distance = Math.abs(delta);
  if (distance <= 0.01) return false;
  const renderedGap = bottomOffset(scroll) - scrollTop;
  // Before there is a bank to reconcile, actual forward room may be small but reachable.
  if (held === 0 && delta > 0 && renderedGap > 0) return true;
  // An interior anchor still earns subpixel corrections. Yield at the end only if the
  // previous hold would already have reached that target without the backward clamp.
  if (distanceToEnd > 0 && !(delta > 0 && delta <= clampReadback + 0.01)) return true;
  // Banking an end residual moves the sizer and clamp together. The two integer CSSOM
  // dimensions can round by one CSS px combined, and scrollTop can snap by a physical px.
  const edgeResolution = 1 + 1 / (scroll.ownerDocument.defaultView?.devicePixelRatio ?? 1);
  return Math.max(distance, distanceToEnd, Math.abs(renderedGap)) > edgeResolution;
};

const clampedBelow = (scroll: HTMLElement, previousTop: number) => {
  if (scroll.scrollTop >= previousTop) return false;
  const bottom = bottomOffset(scroll);
  return previousTop > bottom && scroll.scrollTop >= bottom - 1;
};

const afterTwoFrames = (run: () => void) => {
  let cancel = onNextFrame(() => {
    cancel = onNextFrame(run);
  });
  return () => cancel();
};

export const useWidthReflowAnchor = ({
  virtualizerRef,
  virtualInnerRef,
  getScrollElement,
  latestAtTop,
  resettingView,
  threadViewport,
  widthReflowRef,
  requestCommit,
  bottomFollow,
}: Options) => {
  const control = widthReflowRef?.current;
  const sessionRef = useRef<WidthReflowSession>(undefined);
  const pendingClick = useRef<PendingClickAnchor>(undefined);
  const visibleBlock = useRef<VisibleBlockAnchor>(undefined);
  const snapshotTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latestAtTopRef = useLatestRef(latestAtTop);
  const cancelSettle = useRef<() => void>(undefined);
  const cancelClickExpiry = useRef<() => void>(undefined);
  const committed = useRef<{
    scroll: HTMLDivElement;
    inner: HTMLDivElement;
    clientWidth: number;
    viewWidth: number;
    clientHeight: number;
    scrollHeight: number;
    scrollTop: number;
    openingPin?: { top: number; revision: number };
    outsideListHeight: number;
    beforeList: Element | null;
  }>(undefined);
  const committedListTopRef = useRef(0);
  const listHasLayoutRef = useRef(false);
  const readCommittedListTop = useCallback(
    (scroll: HTMLDivElement, inner: HTMLDivElement | null) => {
      const geometry = committed.current;
      return geometry?.scroll === scroll &&
        geometry.inner === inner &&
        geometry.viewWidth > 0 &&
        listHasLayoutRef.current &&
        scroll.isConnected &&
        inner.isConnected
        ? committedListTopRef.current
        : undefined;
    },
    []
  );
  const expectedScrollTop = useRef(0);
  const getKind = useCallback(() => sessionRef.current?.kind, []);
  const ownsOffset = useCallback(
    () => sessionRef.current?.kind === 'row' || pinsTop(sessionRef.current, latestAtTopRef.current),
    [latestAtTopRef]
  );
  const elementNeedsCorrection = useCallback((scroll: HTMLElement) => {
    const session = sessionRef.current;
    if (session?.kind !== 'row' || !session.element?.isConnected) return false;
    // This is the live, post-wrap position, never the pre-resize snapshot.
    const y = session.element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    return Math.abs(y - session.anchorY) > 0.5;
  }, []);
  const noteWrite = useCallback((scrollTop: number) => {
    expectedScrollTop.current = scrollTop;
  }, []);
  const writeTop = useCallback(
    (scroll: HTMLElement, target: number) => {
      const before = scroll.scrollTop;
      if (Math.abs(target - before) > 0.01) {
        scroll.scrollTop = target;
        if (scroll.scrollTop !== before) noteWrite(scroll.scrollTop);
      }
      return scroll.scrollTop;
    },
    [noteWrite]
  );
  const applySessionAnchor = useCallback(
    (
      v: TimelineVirtualizer,
      scrollEl: HTMLDivElement,
      inner: HTMLDivElement,
      session: WidthReflowSession,
      options: {
        viewTop?: number;
        commitOnHoldAdjustment: boolean;
        previousScrollTop?: number;
        onClampedWrite?: OnClampedWrite;
      }
    ) => {
      if (
        session.kind === 'live-end' &&
        threadViewport &&
        (bottomFollow?.canAutoWrite() === false || isDisclosureRevealActive(scrollEl))
      )
        return;
      const measurements = readVirtualizerMeasurements(v);
      // Read first: on iOS this can add to the hold.
      const scrollTop = scrollEl.scrollTop;
      const held = readVirtualizerHoldOffset(v);
      const logicalTop = scrollTop + held;
      const pinnedTop = pinsTop(session, latestAtTopRef.current);
      const writable = canWriteScroll(v);
      const layout =
        !writable && !pinnedTop ? measureUnshiftedListLayout(v, scrollEl, inner) : undefined;
      const listTop = layout?.listTop ?? committedListTopRef.current;
      const element = session.kind === 'row' ? session.element : undefined;
      const elementTop =
        element?.isConnected && inner.contains(element)
          ? element.getBoundingClientRect().top
          : undefined;
      const clip = element?.closest(COLLAPSED_MESSAGE_SELECTOR);
      let target: number | undefined;
      if (session.kind === 'row') {
        if (
          element &&
          elementTop !== undefined &&
          (!clip || !inner.contains(clip) || elementTop < clip.getBoundingClientRect().bottom)
        ) {
          target = solveWidthReflowElementOffset(session, v, inner, element, elementTop, listTop);
          if (target === undefined && writable) {
            const viewTop = options.viewTop ?? scrollEl.getBoundingClientRect().top;
            target = Math.max(0, logicalTop + elementTop - viewTop - session.anchorY);
          }
        }
        target ??= solveWidthReflowOffset(session, measurements, listTop);
      } else {
        target = layout?.maxScroll ?? (pinnedTop ? 0 : bottomOffset(scrollEl)) + held;
      }
      if (target !== undefined) {
        if (!writable) {
          // Inertia owns the DOM offset. Replace only the not-yet-applied part of the hold.
          v.scrollOffset = logicalTop;
          if (layout) {
            const clampedTarget = Math.min(layout.maxScroll, target);
            const delta = clampedTarget - logicalTop;
            const clampReadback =
              held === 0 ? 0 : (options.previousScrollTop ?? scrollTop) - scrollTop;
            if (
              needsHeldReflowAdjustment(
                scrollEl,
                scrollTop,
                delta,
                layout.maxScroll - clampedTarget,
                held,
                clampReadback
              ) &&
              applyVirtualizerScrollAdjustment(v, delta) &&
              options.commitOnHoldAdjustment
            ) {
              requestCommit();
            }
          }
        } else {
          const desiredTop = Math.max(0, target - held);
          let written = writeTop(scrollEl, desiredTop);
          if (written < desiredTop - 0.5 && options.onClampedWrite?.(desiredTop, scrollEl, inner)) {
            written = writeTop(scrollEl, desiredTop);
          }
          v.scrollOffset = written + held;
        }
      }
      if (committed.current?.scroll === scrollEl) committed.current.scrollTop = scrollEl.scrollTop;
    },
    [bottomFollow, latestAtTopRef, requestCommit, threadViewport, writeTop]
  );
  const applyDirectAnchor = useCallback(
    (v: TimelineVirtualizer, onClampedWrite: OnClampedWrite) => {
      const session = sessionRef.current;
      const scrollEl = getScrollElement();
      const inner = virtualInnerRef.current;
      if (!session || !ownsOffset() || !scrollEl || !inner) return;
      applySessionAnchor(v, scrollEl, inner, session, {
        commitOnHoldAdjustment: false,
        onClampedWrite,
      });
    },
    [applySessionAnchor, getScrollElement, ownsOffset, virtualInnerRef]
  );
  const syncListTop = useCallback(
    (scroll: HTMLElement, viewTop = scroll.getBoundingClientRect().top) => {
      const inner = virtualInnerRef.current;
      const rect = inner?.getBoundingClientRect();
      listHasLayoutRef.current = !!rect && rect.width > 0;
      if (rect) committedListTopRef.current = scroll.scrollTop + rect.top - viewTop;
      return committedListTopRef.current;
    },
    [virtualInnerRef]
  );
  const clearClick = useCallback(() => {
    cancelClickExpiry.current?.();
    cancelClickExpiry.current = undefined;
    pendingClick.current = undefined;
  }, []);
  const clearBlock = useCallback(() => {
    clearTimeout(snapshotTimer.current);
    snapshotTimer.current = undefined;
    visibleBlock.current = undefined;
  }, []);
  const snapshotBlock = useCallback(
    (scroll: HTMLDivElement) => {
      if (sessionRef.current) return;
      visibleBlock.current = undefined;
      const previous = committed.current;
      const v = virtualizerRef.current;
      const { scrollTop, clientWidth, clientHeight } = scroll;
      if (
        previous?.scroll !== scroll ||
        !previous.inner.isConnected ||
        clientWidth !== previous.clientWidth ||
        scrollTop <= 0 ||
        hasAnySmoothScrollPhase(v) ||
        clampedBelow(scroll, previous.scrollTop)
      )
        return;
      const headerInset = readTopInset(scroll);
      const readingRow = findWidthReflowRow(
        v.measurementsCache,
        scrollTop + readVirtualizerHoldOffset(v) + headerInset - committedListTopRef.current,
        clientHeight - headerInset
      );
      if (!readingRow?.offsetInRow || scroll.getBoundingClientRect().width !== previous.viewWidth)
        return;
      const { index, key, size } = readingRow.item;
      const cached = v.elementsCache.get(key);
      const row =
        cached && previous.inner.contains(cached)
          ? cached
          : previous.inner.querySelector(`[data-index="${index}"]`);
      if (!row) return;
      const block = findVisibleBlockInRow(row, scroll, headerInset);
      if (block) visibleBlock.current = { ...block, rowKey: key, rowSize: size, scrollTop };
    },
    [virtualizerRef]
  );
  const snapshotAtRest = useCallback(
    (scroll: HTMLDivElement) => {
      clearTimeout(snapshotTimer.current);
      snapshotTimer.current = setTimeout(() => snapshotBlock(scroll), SCROLL_QUIESCENCE_IDLE_MS);
    },
    [snapshotBlock]
  );
  const reset = useCallback(() => {
    cancelSettle.current?.();
    cancelSettle.current = undefined;
    sessionRef.current = undefined;
    clearClick();
  }, [clearClick]);
  const finish = useCallback(
    (scroll: HTMLDivElement) => {
      const session = sessionRef.current;
      const clickOwned = session?.kind === 'row' && session.clickOwned === true;
      reset();
      control?.onSettled?.(clickOwned);
      if (committed.current?.scroll === scroll)
        committed.current.viewWidth = scroll.getBoundingClientRect().width;
      snapshotBlock(scroll);
    },
    [control, reset, snapshotBlock]
  );

  const ensure = useCallback(
    (scroll: HTMLDivElement) => {
      const v = virtualizerRef.current;
      const previous = committed.current;
      if (!v || previous?.scroll !== scroll) return undefined;
      if (hasAnySmoothScrollPhase(v)) {
        reset();
        return undefined;
      }
      if (!sessionRef.current) {
        const pin = previous.openingPin;
        const placed = pin?.revision === bottomFollow?.readRevision() ? pin : undefined;
        if (placed && scroll.scrollTop < placed.top - 1 && !clampedBelow(scroll, placed.top)) {
          // Leave unreported reader motion for the opening owner to release, not the old anchor.
          previous.scrollTop = scroll.scrollTop;
          return false;
        }
        const block = visibleBlock.current;
        sessionRef.current = captureWidthReflowSession({
          measurements: v.measurementsCache,
          pendingClickAnchor: pendingClick.current,
          visibleBlockAnchor: block && previous.inner.contains(block.element) ? block : undefined,
          latestAtTop: latestAtTopRef.current,
          scrollTop: placed?.top ?? previous.scrollTop,
          scrollHeight: previous.scrollHeight,
          clientHeight: previous.clientHeight,
          holdOffset: readVirtualizerHoldOffset(v),
          wasNearBottom:
            (placed ? true : control?.readWasNearBottom?.()) ??
            bottomFollow?.isFollowing(previous, latestAtTopRef.current),
          listTop: committedListTopRef.current,
          headerInset: readTopInset(scroll),
        });
        clearClick();
        clearBlock();
        expectedScrollTop.current = scroll.scrollTop;
      }
      if (!sessionRef.current) return undefined;
      cancelSettle.current?.();
      // Eviction can change list height even if no mounted row changed. Keep it out of RO.
      cancelSettle.current = afterTwoFrames(() => {
        cancelSettle.current = undefined;
        const session = sessionRef.current;
        if (!session || scroll.clientWidth <= 0 || hasAnySmoothScrollPhase(v)) {
          reset();
          return;
        }
        const evicted = evictOffscreenItemSizes(v.itemSizeCache, v.elementsCache);
        if (evicted > 0) markItemSizeCacheInvalidated(v);
        session.settled = true;
        const pinnedTop = pinsTop(session, latestAtTopRef.current);
        const liveEndNeedsCorrection = () => {
          const inner = virtualInnerRef.current;
          if (canWriteScroll(v) || !inner) return bottomOffset(scroll) - scroll.scrollTop > 1;
          const { maxScroll: target } = measureUnshiftedListLayout(v, scroll, inner);
          const top = scroll.scrollTop;
          const held = readVirtualizerHoldOffset(v);
          return needsHeldReflowAdjustment(scroll, top, target - (top + held), 0, held);
        };
        if (
          evicted > 0 ||
          widthChangedFrom(committed.current?.clientWidth ?? 0, scroll.clientWidth) ||
          (session.kind !== 'row' &&
            (pinnedTop ? scroll.scrollTop !== 0 : liveEndNeedsCorrection()))
        ) {
          flushSync(requestCommit);
        } else finish(scroll);
      });
      return undefined;
    },
    [
      bottomFollow,
      clearBlock,
      clearClick,
      control,
      finish,
      latestAtTopRef,
      requestCommit,
      reset,
      virtualInnerRef,
      virtualizerRef,
    ]
  );

  const scroll = getScrollElement();
  const clientWidth = scroll?.clientWidth ?? 0;
  const previous = committed.current;
  const widthChangedInRender =
    previous?.scroll === scroll && widthChangedFrom(previous?.clientWidth ?? 0, clientWidth);
  // Capture before setOptions can re-estimate unmeasured rows at the new width.
  if (resettingView || hasAnySmoothScrollPhase(virtualizerRef.current)) {
    reset();
    clearBlock();
  } else if (scroll && widthChangedInRender) ensure(scroll);

  const plan = (v: TimelineVirtualizer, canResizeList: boolean): WidthReflowSession | undefined => {
    const session = sessionRef.current;
    if (!session || !scroll) return undefined;
    if (pinsTop(session, latestAtTop)) v.scrollOffset = 0;
    else if (session.kind === 'row') {
      const offset = solveWidthReflowOffset(
        session,
        readVirtualizerMeasurements(v),
        committedListTopRef.current
      );
      if (offset !== undefined) {
        v.scrollOffset = offset;
        clearPendingVirtualizerAnchor(v);
      }
    } else if (session.settled || (widthChangedInRender && canResizeList)) {
      v.scrollOffset =
        Math.max(0, committedListTopRef.current + v.getTotalSize() - scroll.clientHeight) +
        readVirtualizerHoldOffset(v);
    } else if (canWriteScroll(v)) return undefined;
    return session;
  };

  const commit = (v: TimelineVirtualizer, session?: WidthReflowSession) => {
    const inner = virtualInnerRef.current;
    const committedWidth = scroll?.clientWidth ?? 0;
    if (!scroll || !inner || !committedWidth) {
      committed.current = undefined;
      clearBlock();
      return;
    }
    // A sibling can resize the scroller in this commit. Keep the old geometry until capture.
    if (
      !resettingView &&
      !sessionRef.current &&
      !hasAnySmoothScrollPhase(v) &&
      previous?.scroll === scroll &&
      widthChangedFrom(previous.clientWidth, committedWidth)
    )
      return;
    const { clientHeight, scrollHeight } = scroll;
    // Ignore sizer-only changes. The preceding sibling also catches a toggle or loading
    // placeholder disappearing while scrollHeight is still floored by the viewport.
    const outsideListHeight = Math.round(
      scrollHeight - (Number.parseFloat(inner.style?.height ?? '') || 0)
    );
    const beforeList = inner.previousElementSibling;
    const syncGeometry =
      resettingView ||
      widthChangedInRender ||
      sessionRef.current ||
      !previous ||
      !listHasLayoutRef.current ||
      previous.scroll !== scroll ||
      previous.inner !== inner ||
      previous.outsideListHeight !== outsideListHeight ||
      previous.beforeList !== beforeList;
    const earlyClamp = previous?.scroll === scroll && clampedBelow(scroll, previous.scrollTop);
    const view = syncGeometry || earlyClamp ? scroll.getBoundingClientRect() : undefined;
    // A fractional width change can clamp the DOM before the observer reports it.
    if (earlyClamp && !resettingView && !sessionRef.current && view?.width !== previous.viewWidth)
      return;
    if (syncGeometry) syncListTop(scroll, view?.top);
    committed.current = {
      scroll,
      inner,
      clientWidth: committedWidth,
      viewWidth: view?.width ?? previous?.viewWidth ?? committedWidth,
      clientHeight,
      scrollHeight,
      scrollTop: scroll.scrollTop,
      outsideListHeight,
      beforeList,
    };
    if (!session || session !== sessionRef.current) {
      if (!sessionRef.current && (resettingView || previous?.inner !== inner)) {
        snapshotBlock(scroll);
        // The initial virtual range may not have mounted the reading row yet.
        if (!visibleBlock.current && scroll.scrollTop > 0) snapshotAtRest(scroll);
      }
      return;
    }
    // The new row positions and list height are in the DOM; don't clamp to the old sizer.
    applySessionAnchor(v, scroll, inner, session, {
      viewTop: view?.top ?? 0,
      commitOnHoldAdjustment: true,
      previousScrollTop:
        previous?.scroll === scroll &&
        previous.viewWidth === view?.width &&
        previous.clientHeight === clientHeight
          ? previous.scrollTop
          : undefined,
    });
    if (session.settled) finish(scroll);
  };

  useLayoutEffect(() => {
    const scroll = getScrollElement();
    if (!scroll) return undefined;
    if (control) {
      control.isActive = () => !!sessionRef.current;
      control.ownsHeldOffset = () => {
        const v = virtualizerRef.current;
        // The core must publish and release a banked hold even after the width session settles.
        return (
          readVirtualizerHoldOffset(v) !== 0 ||
          ((threadViewport || !!sessionRef.current) && !canWriteScroll(v))
        );
      };
      control.reset = reset;
      control.onViewportResize = (rewrapped, topGrowth) => {
        if (rewrapped && ensure(scroll) === false) return false;
        const session = sessionRef.current;
        if (latestAtTopRef.current || (session && session.kind !== 'live-end')) return false;
        const v = virtualizerRef.current;
        if (topGrowth > 0 && !canWriteScroll(v)) {
          if (!session && !control.readWasNearBottom?.()) return false;
          const inner = virtualInnerRef.current;
          // Price the live end through core even before a hold has banked its first delta.
          if (inner)
            applySessionAnchor(v, scroll, inner, session ?? { kind: 'live-end', settled: false }, {
              commitOnHoldAdjustment: !session,
            });
          // Only request a deferred pin if the session or core owns a hold to release.
          return control.ownsHeldOffset?.() ?? false;
        }
        return session ? true : undefined;
      };
      control.noteWrite = noteWrite;
      control.noteThreadOpeningPin = () => {
        // The opening pin lands after our layout commit but before native scroll readback.
        const previous = committed.current;
        const top = scroll.scrollTop;
        if (
          bottomFollow &&
          previous?.scroll === scroll &&
          Math.abs(top - bottomOffset(scroll)) <= 1
        )
          previous.openingPin = { top, revision: bottomFollow.readRevision() };
        const session = sessionRef.current;
        if (!session || session.kind === 'live-end') return;
        // A pin after cached rows become live supersedes the old reading position.
        // Keep the reflow session alive to evict stale offscreen measurements.
        sessionRef.current = { kind: 'live-end', settled: session.settled };
      };
    }
    const onClick = (event: MouseEvent) => {
      const inner = virtualInnerRef.current;
      if (!(event.target instanceof Element) || !inner?.contains(event.target)) return;
      const element = event.target.closest('a, button, [role="link"], [role="button"]');
      const tile = element?.closest('[data-index]');
      if (!element || !tile || !inner.contains(tile)) return;
      const rowIndex = Number(tile.getAttribute('data-index'));
      const rowKey = virtualizerRef.current.options.getItemKey(rowIndex);
      const viewportY = element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      clearClick();
      pendingClick.current = {
        element,
        rowKey,
        rowIndex,
        viewportY,
        scrollTop: scroll.scrollTop,
        scrollHeight: scroll.scrollHeight,
      };
      cancelClickExpiry.current = afterTwoFrames(() => {
        cancelClickExpiry.current = undefined;
        pendingClick.current = undefined;
      });
    };
    const onPointerDown = () => {
      snapshotBlock(scroll);
      clearClick();
    };
    const onScroll = (event: Event) => {
      const previous = committed.current;
      if (
        event.target !== scroll ||
        previous?.scroll !== scroll ||
        scroll.clientWidth !== previous.clientWidth ||
        clampedBelow(scroll, previous.scrollTop)
      )
        return;
      if (pendingClick.current && !isPendingClickAnchorValid(pendingClick.current, scroll))
        clearClick();
      const top = scroll.scrollTop;
      const session = sessionRef.current;
      if (session) {
        if (Math.abs(top - expectedScrollTop.current) <= SCROLL_READBACK_TOLERANCE_PX) return;
        // A live-end pin can write after this ledger's layout effect.
        if (pinsTop(session, latestAtTopRef.current)) {
          if (Math.abs(top) <= TOP_EDGE_TOLERANCE_PX) return;
        } else if (
          session.kind === 'live-end' &&
          Math.abs(top - bottomOffset(scroll)) <= SCROLL_READBACK_TOLERANCE_PX
        )
          return;
        reset();
      }
      if (Math.abs(top - previous.scrollTop) > 1) visibleBlock.current = undefined;
      previous.scrollTop = top;
      previous.openingPin = undefined;
      snapshotAtRest(scroll);
    };
    scroll.addEventListener('click', onClick, true);
    scroll.addEventListener('scroll', onScroll, { passive: true, capture: true });
    scroll.ownerDocument?.addEventListener('pointerdown', onPointerDown, true);
    scroll.ownerDocument?.addEventListener('keydown', clearClick, true);
    READER_INTENT_EVENTS.forEach((name) =>
      scroll.addEventListener(name, reset, { passive: true, capture: true })
    );
    return () => {
      scroll.removeEventListener('click', onClick, true);
      scroll.removeEventListener('scroll', onScroll, true);
      scroll.ownerDocument?.removeEventListener('pointerdown', onPointerDown, true);
      scroll.ownerDocument?.removeEventListener('keydown', clearClick, true);
      READER_INTENT_EVENTS.forEach((name) => scroll.removeEventListener(name, reset, true));
      if (control) {
        control.isActive = undefined;
        control.ownsHeldOffset = undefined;
        control.reset = undefined;
        control.onViewportResize = undefined;
        control.noteWrite = undefined;
        control.noteThreadOpeningPin = undefined;
      }
      reset();
      clearBlock();
    };
  }, [
    applySessionAnchor,
    bottomFollow,
    threadViewport,
    clearBlock,
    clearClick,
    control,
    ensure,
    getScrollElement,
    latestAtTopRef,
    noteWrite,
    reset,
    snapshotAtRest,
    snapshotBlock,
    virtualInnerRef,
    virtualizerRef,
  ]);

  const reflow = useMemo(
    () => ({
      ensure,
      reset,
      getKind,
      elementNeedsCorrection,
      ownsOffset,
      applyDirectAnchor,
      writeTop,
      syncListTop,
      committedListTopRef,
      readCommittedListTop,
    }),
    [
      applyDirectAnchor,
      ensure,
      getKind,
      elementNeedsCorrection,
      ownsOffset,
      readCommittedListTop,
      reset,
      syncListTop,
      writeTop,
    ]
  );
  return { reflow, plan, commit };
};
