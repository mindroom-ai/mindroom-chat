import { type RefObject, useLayoutEffect } from 'react';
import { isAtLatestEdge } from '../event-store/timeline/timelineScrollUtils';
import type { BottomFollowOwner } from './bottomFollowOwner';
import { isDisclosureRevealActive } from '../ui/disclosureReveal';
import type { WidthReflowControl } from './useWidthReflowAnchor';

/**
 * Keeps the latest row visible when the viewport shrinks or an inset grows. The footer probe
 * measures the bottom inset; the spacer before a sticky header measures the top inset. Either
 * can grow without a viewport resize. A new width also wraps every row anew:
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
  latestAtTop = false,
  topSpacer: HTMLElement | null = null,
  threadViewport = false
): void {
  useLayoutEffect(() => {
    const probe = probeRef.current;
    if (latestAtTop || !scroll || !probe || typeof ResizeObserver === 'undefined') return undefined;
    const reflow = widthReflowRef?.current;
    let inset = probe.offsetHeight;
    let spacerHeight = topSpacer?.offsetHeight ?? 0;
    let viewHeight = scroll.clientHeight;
    let viewWidth = scroll.getBoundingClientRect().width;
    const readGeometry = (height?: number) => ({
      scrollTop: scroll.scrollTop,
      scrollHeight: scroll.scrollHeight,
      clientHeight: height ?? scroll.clientHeight,
    });
    // Read before the sizes change: once they have, the gap they open is not the reader's.
    let geometry = readGeometry(viewHeight);
    const capture = () => {
      geometry = readGeometry();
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
      const nextSpacerHeight = topSpacer?.offsetHeight ?? 0;
      const nextViewHeight = scroll.clientHeight;
      const nextViewWidth = scroll.getBoundingClientRect().width;
      const topGrowth = nextSpacerHeight - spacerHeight;
      const rewrapped = nextViewWidth !== viewWidth;
      const viewportOrFooterResized =
        rewrapped || nextInset !== inset || nextViewHeight !== viewHeight;
      const covered = nextInset - inset + topGrowth + (viewHeight - nextViewHeight);
      spacerHeight = nextSpacerHeight;
      inset = nextInset;
      viewHeight = nextViewHeight;
      viewWidth = nextViewWidth;
      if (
        bottomFollow?.canAutoWrite() === false ||
        (threadViewport && isDisclosureRevealActive(scroll))
      )
        return;
      // Capture before an inset-first report moves the scroller. A late top spacer report
      // also yields to an active reading or click anchor when the width is unchanged.
      const pinBottom =
        (rewrapped || topGrowth > 0
          ? reflow?.onViewportResize?.(rewrapped, topGrowth)
          : undefined) ?? follows();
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
      // A spacer report alone can close the gap without the reader moving toward the end.
      if ((!topSpacer || viewportOrFooterResized || pinBottom) && !reflow?.isActive?.() && !held)
        capture();
    });
    scroll.addEventListener('scroll', onScroll, { passive: true });
    observer.observe(probe);
    observer.observe(scroll);
    if (topSpacer) observer.observe(topSpacer);
    return () => {
      if (reflow) {
        reflow.readWasNearBottom = undefined;
        reflow.onSettled = undefined;
      }
      scroll.removeEventListener('scroll', onScroll);
      observer.disconnect();
    };
  }, [
    bottomFollow,
    followLatestRows,
    latestAtTop,
    probeRef,
    scroll,
    threadViewport,
    topSpacer,
    widthReflowRef,
  ]);
}
