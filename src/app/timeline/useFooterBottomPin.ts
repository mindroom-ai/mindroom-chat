import { type RefObject, useLayoutEffect } from 'react';
import { isAtLatestEdge } from '../event-store/timeline/timelineScrollUtils';
import type { BottomFollowOwner } from './bottomFollowOwner';
import type { WidthReflowControl } from './useWidthReflowAnchor';

/**
 * Keeps a reader at the bottom there while the composer grows and while the scroll area changes
 * size, as when a phone's keyboard opens or the phone is turned. The timeline pads its end by the
 * footer's height (`probe` is an element as tall as that inset); when the inset grows, or the
 * scroll area's height shrinks, the scroll position follows by the same amount, before the next
 * paint. A new width wraps every row anew, and the rows measure again over the next frames:
 * `followLatestRows` asks the focus controller to correct the bottom position in a layout commit
 * (or just after a hold is released). The width is read unrounded, as the ledger reads it: at a
 * change of a fraction of a pixel, a row can wrap anew. A reader up in history keeps their place.
 */
export function useFooterBottomPin(
  scroll: HTMLElement | null,
  probeRef: RefObject<HTMLElement | null>,
  followLatestRows: (deferredForHold: boolean) => void,
  widthReflowRef?: RefObject<WidthReflowControl>,
  bottomFollow?: BottomFollowOwner,
  latestAtTop = false
): void {
  useLayoutEffect(() => {
    const probe = probeRef.current;
    if (latestAtTop || !scroll || !probe || typeof ResizeObserver === 'undefined') return undefined;
    const reflow = widthReflowRef?.current;
    let inset = probe.offsetHeight;
    let viewHeight = scroll.clientHeight;
    let viewWidth = scroll.getBoundingClientRect().width;
    // Read before the sizes change: once they have, the gap they open is not the reader's.
    let geometry = {
      scrollTop: scroll.scrollTop,
      scrollHeight: scroll.scrollHeight,
      clientHeight: viewHeight,
    };
    const capture = () => {
      geometry = {
        scrollTop: scroll.scrollTop,
        scrollHeight: scroll.scrollHeight,
        clientHeight: scroll.clientHeight,
      };
    };
    const follows = () => bottomFollow?.isFollowing(geometry) ?? isAtLatestEdge(geometry);
    const onScroll = () => {
      if (reflow?.isActive?.() || scroll.clientHeight !== viewHeight) return;
      // A clamped scroll event can reach us before either width observer.
      if (scroll.getBoundingClientRect().width === viewWidth) capture();
    };
    if (reflow) {
      reflow.readWasNearBottom = follows;
      reflow.onSettled = (clickOwned) => {
        // Return ownership at the actual end, without promoting a reader merely near it.
        if (clickOwned || scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1)
          capture();
      };
    }
    const observer = new ResizeObserver(() => {
      const nextInset = probe.offsetHeight;
      const nextViewHeight = scroll.clientHeight;
      const nextViewWidth = scroll.getBoundingClientRect().width;
      const covered = nextInset - inset + (viewHeight - nextViewHeight);
      const rewrapped = nextViewWidth !== viewWidth;
      inset = nextInset;
      viewHeight = nextViewHeight;
      viewWidth = nextViewWidth;
      // Capture before a footer-first report can move the scroller.
      const pinBottom = rewrapped ? (reflow?.onWidthChange?.() ?? follows()) : follows();
      const held = reflow?.ownsHeldOffset?.() ?? false;
      if (pinBottom && covered > 0 && !held) {
        const before = scroll.scrollTop;
        scroll.scrollTop += covered;
        if (scroll.scrollTop !== before) reflow?.noteWrite?.(scroll.scrollTop);
      }
      // Don't promote a reader in history when a widening list shrinks under them.
      const followsRows = pinBottom && (rewrapped || (covered > 0 && held));
      // The focus controller must defer even if the first commit it sees releases the hold.
      if (followsRows) followLatestRows(held);
      // A deferred correction has not moved the viewport yet; preserve the pre-resize snapshot.
      if (!reflow?.isActive?.() && !held) capture();
    });
    scroll.addEventListener('scroll', onScroll, { passive: true });
    observer.observe(probe);
    observer.observe(scroll);
    return () => {
      if (reflow) {
        reflow.readWasNearBottom = undefined;
        reflow.onSettled = undefined;
      }
      scroll.removeEventListener('scroll', onScroll);
      observer.disconnect();
    };
  }, [bottomFollow, followLatestRows, latestAtTop, probeRef, scroll, widthReflowRef]);
}
