import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { ReactVirtualizer } from '@tanstack/react-virtual';
import { isScrollNearBottom } from '../event-store/timeline/timelineScrollUtils';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { onNextFrame } from '../lib/nextPaint';
import { readTopInset } from '../ui/styles/threadHeaderInset';
import { READER_INTENT_EVENTS } from './scrollQuiescence';
import {
  asInternals,
  bottomOffset,
  captureWidthReflowSession,
  evictOffscreenItemSizes,
  hasSmoothScroll,
  isPendingClickAnchorValid,
  pinsTop,
  readVirtualizerHoldOffset,
  solveWidthReflowOffset,
  TOP_EDGE_TOLERANCE_PX,
  widthChangedFrom,
  type PendingClickAnchor,
  type WidthReflowSession,
} from './widthReflowAnchor';

/** Shared by the width anchor and footer, whichever sees the resize first. */
export type WidthReflowControl = {
  session?: WidthReflowSession;
  pendingClick?: PendingClickAnchor;
  readWasNearBottom?: () => boolean;
  onWidthChange?: () => boolean | undefined;
  noteWrite?: (scrollTop: number) => void;
  onSettled?: (clickOwned: boolean) => void;
};

type TimelineVirtualizer = ReactVirtualizer<HTMLDivElement, Element>;
type Options = {
  virtualizerRef: RefObject<TimelineVirtualizer>;
  virtualInnerRef: RefObject<HTMLDivElement | null>;
  getScrollElement: () => HTMLDivElement | null;
  latestAtTop: boolean;
  resettingView: boolean;
  widthReflowRef?: RefObject<WidthReflowControl>;
  requestCommit: () => void;
};

const SCROLL_READBACK_TOLERANCE_PX = 1.5;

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
  widthReflowRef,
  requestCommit,
}: Options) => {
  const local = useRef<WidthReflowControl>({});
  const control = (widthReflowRef ?? local).current;
  const latestAtTopRef = useLatestRef(latestAtTop);
  const cancelSettle = useRef<() => void>(undefined);
  const cancelClickExpiry = useRef<() => void>(undefined);
  const committed = useRef<{
    scroll: HTMLDivElement;
    inner: HTMLDivElement;
    clientWidth: number;
    clientHeight: number;
    scrollHeight: number;
    outsideListHeight: number;
    beforeList: Element | null;
  }>(undefined);
  const committedListTopRef = useRef(0);
  const captureScrollTopRef = useRef(0);
  const lastWrittenScrollTopRef = useRef<number>(undefined);
  const getKind = useCallback(() => control.session?.kind, [control]);
  const ownsOffset = useCallback(
    () => control.session?.kind === 'row' || pinsTop(control.session, latestAtTopRef.current),
    [control, latestAtTopRef]
  );
  const hasClickRow = useCallback(
    () => control.session?.kind === 'row' && !!control.session.element,
    [control]
  );
  const noteWrite = useCallback((scrollTop: number) => {
    lastWrittenScrollTopRef.current = scrollTop;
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
  const syncListTop = useCallback(
    (scroll: HTMLElement, viewTop = scroll.getBoundingClientRect().top) => {
      const inner = virtualInnerRef.current;
      if (inner)
        committedListTopRef.current =
          scroll.scrollTop + inner.getBoundingClientRect().top - viewTop;
      return committedListTopRef.current;
    },
    [virtualInnerRef]
  );
  const clearClick = useCallback(() => {
    cancelClickExpiry.current?.();
    cancelClickExpiry.current = undefined;
    control.pendingClick = undefined;
  }, [control]);
  const reset = useCallback(() => {
    cancelSettle.current?.();
    cancelSettle.current = undefined;
    control.session = undefined;
    lastWrittenScrollTopRef.current = undefined;
    clearClick();
  }, [clearClick, control]);
  const finish = useCallback(() => {
    const clickOwned = hasClickRow();
    reset();
    control.onSettled?.(clickOwned);
  }, [control, hasClickRow, reset]);

  const ensure = useCallback(
    (scroll: HTMLDivElement) => {
      const v = virtualizerRef.current;
      const previous = committed.current;
      if (!v || previous?.scroll !== scroll) return;
      if (hasSmoothScroll(v)) {
        reset();
        return;
      }
      if (!control.session) {
        const { scrollTop, scrollHeight, clientHeight } = scroll;
        control.session = captureWidthReflowSession({
          measurements: v.measurementsCache,
          pendingClickAnchor: control.pendingClick,
          latestAtTop: latestAtTopRef.current,
          scrollTop,
          holdOffset: readVirtualizerHoldOffset(v),
          scrollHeight,
          clientHeight,
          wasNearBottom:
            control.readWasNearBottom?.() ??
            isScrollNearBottom({
              scrollTop,
              scrollHeight: previous.scrollHeight,
              clientHeight: previous.clientHeight,
            }),
          wasScrollable: previous.scrollHeight > previous.clientHeight,
          listTop: committedListTopRef.current,
          topInset: readTopInset(scroll),
        });
        clearClick();
        captureScrollTopRef.current = scrollTop;
        lastWrittenScrollTopRef.current = undefined;
      }
      if (!control.session) return;
      cancelSettle.current?.();
      // Eviction can change list height even if no mounted row changed. Keep it out of RO.
      cancelSettle.current = afterTwoFrames(() => {
        cancelSettle.current = undefined;
        const session = control.session;
        if (!session || scroll.clientWidth <= 0 || hasSmoothScroll(v)) {
          reset();
          return;
        }
        const evicted = evictOffscreenItemSizes(v.itemSizeCache, v.elementsCache);
        if (evicted > 0) {
          const internal = asInternals(v)!;
          internal.pendingMin = 0;
          internal.itemSizeCacheVersion = (internal.itemSizeCacheVersion ?? 0) + 1;
        }
        session.settled = true;
        const pinnedTop = pinsTop(session, latestAtTopRef.current);
        if (
          evicted > 0 ||
          widthChangedFrom(committed.current?.clientWidth ?? 0, scroll.clientWidth) ||
          (session.kind !== 'row' &&
            (pinnedTop ? scroll.scrollTop !== 0 : bottomOffset(scroll) - scroll.scrollTop > 1))
        ) {
          flushSync(requestCommit);
        } else finish();
      });
    },
    [clearClick, control, finish, latestAtTopRef, requestCommit, reset, virtualizerRef]
  );

  const scroll = getScrollElement();
  const clientWidth = scroll?.clientWidth ?? 0;
  const previous = committed.current;
  const widthChangedInRender =
    previous?.scroll === scroll && widthChangedFrom(previous?.clientWidth ?? 0, clientWidth);
  // Capture before setOptions can re-estimate unmeasured rows at the new width.
  if (resettingView || hasSmoothScroll(virtualizerRef.current)) reset();
  else if (scroll && widthChangedInRender) ensure(scroll);

  const plan = (v: TimelineVirtualizer, canResizeList: boolean): WidthReflowSession | undefined => {
    const { session } = control;
    if (!session || !scroll) return undefined;
    const internal = asInternals(v)!;
    if (session.kind === 'row' || session.kind === 'start') {
      const offset =
        session.kind === 'start'
          ? 0
          : solveWidthReflowOffset(
              session,
              internal.getMeasurements?.() ?? v.measurementsCache,
              committedListTopRef.current
            );
      if (offset !== undefined) {
        v.scrollOffset = offset;
        internal.pendingScrollAnchor = null;
      }
    } else if (latestAtTop) {
      v.scrollOffset = 0;
    } else if (session.settled || (widthChangedInRender && canResizeList)) {
      v.scrollOffset =
        Math.max(0, committedListTopRef.current + v.getTotalSize() - scroll.clientHeight) +
        readVirtualizerHoldOffset(v);
    } else return undefined;
    return session;
  };

  const commit = (v: TimelineVirtualizer, session?: WidthReflowSession) => {
    const inner = virtualInnerRef.current;
    if (!scroll || !inner || !clientWidth) {
      committed.current = undefined;
      return;
    }
    const { clientHeight, scrollHeight } = scroll;
    // Ignore sizer-only changes. The preceding sibling also catches a toggle or loading
    // placeholder disappearing while scrollHeight is still floored by the viewport.
    const outsideListHeight = Math.round(
      scrollHeight - (Number.parseFloat(inner.style?.height ?? '') || 0)
    );
    const beforeList = inner.previousElementSibling;
    const click = session?.kind === 'row' ? session.element : undefined;
    const syncGeometry =
      resettingView ||
      widthChangedInRender ||
      control.session ||
      !previous ||
      previous.scroll !== scroll ||
      previous.inner !== inner ||
      previous.outsideListHeight !== outsideListHeight ||
      previous.beforeList !== beforeList;
    const viewTop = syncGeometry ? scroll.getBoundingClientRect().top : 0;
    if (syncGeometry) syncListTop(scroll, viewTop);
    committed.current = {
      scroll,
      inner,
      clientWidth,
      clientHeight,
      scrollHeight,
      outsideListHeight,
      beforeList,
    };
    if (!session || session !== control.session) return;
    // The new row positions and list height are in the DOM; don't clamp to the old sizer.
    const held = readVirtualizerHoldOffset(v);
    const before = scroll.scrollTop;
    const logicalTop = before + held;
    const pinnedTop = pinsTop(session, latestAtTop);
    const target =
      session.kind === 'row'
        ? click?.isConnected && inner.contains(click)
          ? Math.max(0, logicalTop + click.getBoundingClientRect().top - viewTop - session.anchorY)
          : solveWidthReflowOffset(session, v.measurementsCache, committedListTopRef.current)
        : (pinnedTop ? 0 : bottomOffset(scroll)) + held;
    if (target !== undefined) {
      const internal = asInternals(v);
      if (internal?._canWriteScroll?.() === false) {
        // Inertia owns the DOM offset. Replace only the not-yet-applied part of the hold.
        v.scrollOffset = logicalTop;
        if (
          !pinnedTop &&
          Math.abs(target - logicalTop) > 0.01 &&
          internal.applyScrollAdjustment?.(target - logicalTop)
        )
          requestCommit();
      } else {
        v.scrollOffset = writeTop(scroll, Math.max(0, target - held)) + held;
      }
    }
    if (session.settled) finish();
  };

  useLayoutEffect(() => {
    const scroll = getScrollElement();
    if (!scroll) return undefined;
    control.onWidthChange = () => {
      ensure(scroll);
      return control.session
        ? control.session.kind === 'live-end' && !latestAtTopRef.current
        : undefined;
    };
    control.noteWrite = noteWrite;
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
      control.pendingClick = {
        element,
        rowKey,
        rowIndex,
        viewportY,
        scrollTop: scroll.scrollTop,
        scrollHeight: scroll.scrollHeight,
      };
      cancelClickExpiry.current = afterTwoFrames(() => {
        cancelClickExpiry.current = undefined;
        control.pendingClick = undefined;
      });
    };
    const onScroll = () => {
      if (control.pendingClick && !isPendingClickAnchorValid(control.pendingClick, scroll))
        clearClick();
      if (!control.session) return;
      const top = scroll.scrollTop;
      const expected = lastWrittenScrollTopRef.current ?? captureScrollTopRef.current;
      if (Math.abs(top - expected) <= SCROLL_READBACK_TOLERANCE_PX) return;
      // A live-end pin can write after this ledger's layout effect.
      if (pinsTop(control.session, latestAtTopRef.current)) {
        if (Math.abs(top) <= TOP_EDGE_TOLERANCE_PX) return;
      } else if (
        control.session.kind === 'live-end' &&
        Math.abs(top - bottomOffset(scroll)) <= SCROLL_READBACK_TOLERANCE_PX
      )
        return;
      reset();
    };
    scroll.addEventListener('click', onClick, true);
    scroll.addEventListener('scroll', onScroll, { passive: true, capture: true });
    scroll.ownerDocument?.addEventListener('pointerdown', clearClick, true);
    scroll.ownerDocument?.addEventListener('keydown', clearClick, true);
    READER_INTENT_EVENTS.forEach((name) =>
      scroll.addEventListener(name, reset, { passive: true, capture: true })
    );
    return () => {
      scroll.removeEventListener('click', onClick, true);
      scroll.removeEventListener('scroll', onScroll, true);
      scroll.ownerDocument?.removeEventListener('pointerdown', clearClick, true);
      scroll.ownerDocument?.removeEventListener('keydown', clearClick, true);
      READER_INTENT_EVENTS.forEach((name) => scroll.removeEventListener(name, reset, true));
      control.onWidthChange = undefined;
      control.noteWrite = undefined;
      reset();
    };
  }, [
    clearClick,
    control,
    ensure,
    getScrollElement,
    latestAtTopRef,
    noteWrite,
    reset,
    virtualInnerRef,
    virtualizerRef,
  ]);

  const reflow = useMemo(
    () => ({
      ensure,
      reset,
      getKind,
      hasClickRow,
      ownsOffset,
      writeTop,
      syncListTop,
      committedListTopRef,
    }),
    [ensure, getKind, hasClickRow, ownsOffset, reset, syncListTop, writeTop]
  );
  return { reflow, plan, commit };
};
