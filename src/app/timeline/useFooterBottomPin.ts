import { type RefObject, useLayoutEffect } from 'react';
import { isScrollNearBottom } from '../event-store/timeline/timelineScrollUtils';

const nearBottom = (scroll: HTMLElement) =>
  isScrollNearBottom({
    scrollHeight: scroll.scrollHeight,
    scrollTop: scroll.scrollTop,
    clientHeight: scroll.clientHeight,
  });

/**
 * Keeps a reader at the bottom there while the composer grows and while the scroll area changes
 * size, as when a phone's keyboard opens or the phone is turned. The timeline pads its end by the
 * footer's height (`probe` is an element as tall as that inset); when the inset grows, or the
 * scroll area's height shrinks, the scroll position follows by the same amount, before the next
 * paint. A new width wraps every row anew, and the rows measure again over the next frames:
 * `followLatestRows` asks the timeline to keep its newest row at the bottom until the reader
 * scrolls. The width is read unrounded, as the timeline's ledger reads it: a row wraps anew at a
 * change of a fraction of a pixel. A reader up in the history keeps their place.
 */
export function useFooterBottomPin(
  scroll: HTMLElement | null,
  probeRef: RefObject<HTMLElement | null>,
  followLatestRows: () => void,
  widthReflow?: {
    isActive: () => boolean;
    hasClickAnchor?: () => boolean;
    /** Capture the anchor before a footer-first width report can move the scroll position. */
    onWidthChange?: () => boolean | undefined;
    noteWrite?: (scrollTop: number) => void;
    setReadWasNearBottom?: (reader?: () => boolean) => void;
    setOnSettled?: (handler?: (clickOwned: boolean) => void) => void;
  }
): void {
  useLayoutEffect(() => {
    const probe = probeRef.current;
    if (!scroll || !probe || typeof ResizeObserver === 'undefined') return undefined;
    let inset = probe.offsetHeight;
    let viewHeight = scroll.clientHeight;
    let viewWidth = scroll.getBoundingClientRect().width;
    // Read before the sizes change: once they have, the gap they open is not the reader's.
    let readerAtBottom = nearBottom(scroll);
    widthReflow?.setReadWasNearBottom?.(() => readerAtBottom);
    const onScroll = () => {
      if (!widthReflow?.isActive()) readerAtBottom = nearBottom(scroll);
    };
    widthReflow?.setOnSettled?.((clickOwned) => {
      // Return ownership at the actual end, without promoting a reader merely near it.
      if (clickOwned || scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1)
        readerAtBottom = nearBottom(scroll);
    });
    const observer = new ResizeObserver(() => {
      const nextInset = probe.offsetHeight;
      const nextViewHeight = scroll.clientHeight;
      const nextViewWidth = scroll.getBoundingClientRect().width;
      const covered = nextInset - inset + (viewHeight - nextViewHeight);
      const rewrapped = nextViewWidth !== viewWidth;
      inset = nextInset;
      viewHeight = nextViewHeight;
      viewWidth = nextViewWidth;
      const pinBottom = rewrapped
        ? (widthReflow?.onWidthChange?.() ?? readerAtBottom)
        : readerAtBottom;
      const clickOwnsRewrap = rewrapped && !!widthReflow?.hasClickAnchor?.();
      if (pinBottom && covered > 0 && !clickOwnsRewrap) {
        const before = scroll.scrollTop;
        scroll.scrollTop += covered;
        if (scroll.scrollTop !== before) widthReflow?.noteWrite?.(scroll.scrollTop);
      }
      // Don't promote a reader in history when a widening list shrinks under them.
      const followsRows = pinBottom && rewrapped && !clickOwnsRewrap;
      if (followsRows) followLatestRows();
      if (widthReflow && rewrapped) readerAtBottom = followsRows;
      else if (!widthReflow?.isActive()) readerAtBottom = followsRows || nearBottom(scroll);
    });
    scroll.addEventListener('scroll', onScroll, { passive: true });
    observer.observe(probe);
    observer.observe(scroll);
    return () => {
      widthReflow?.setReadWasNearBottom?.(undefined);
      widthReflow?.setOnSettled?.(undefined);
      scroll.removeEventListener('scroll', onScroll);
      observer.disconnect();
    };
  }, [followLatestRows, probeRef, scroll, widthReflow]);
}
