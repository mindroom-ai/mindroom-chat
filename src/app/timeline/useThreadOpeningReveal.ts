import { type RefObject, useEffect, useLayoutEffect, useMemo } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { reactionOrEditEvent } from '../matrix/room';
import { useViewScopedFlag, useViewScopedState } from './roomTimelineViewScope';
import type { ThreadViewportTrace } from './threadViewportTrace';

/** The budget for deciding how to present the available thread history. */
export const THREAD_REVEAL_AFTER_MS = 1_500;

type ThreadOpeningRevealOptions = {
  /** The view shown: the room and its open thread. */
  viewKey: string;
  trace?: ThreadViewportTrace;
  /** Whether the open thread opens at its newest reply (no target event). */
  opensAtLatest: boolean;
  /** Pending evidence or an unread target being placed by the same opening owner. */
  waitsForUnread?: boolean;
  /** A chosen unread position can finish placing without changing layout geometry. */
  placingUnread?: boolean;
  /** Return true only when this commit still needs to render its opening choice. */
  onDeadline?: () => boolean;
  /** The rows of the thread's virtual list. */
  rows: readonly MatrixEvent[];
  foldedIds?: ReadonlySet<string>;
  /** Leading non-event virtual items before the thread's rows. */
  indexOffset?: number;
  scrollRef: RefObject<HTMLElement | null>;
  /** Whether the reader took the position over: a gesture, a jump, a request for older history. */
  readerTookOver: () => boolean;
  scrollOffset?: number | null;
  contentSize?: number;
  viewportSize?: number;
  rangeEnd?: number;
  readerScrolled?: boolean;
};

/** Hide the estimated window until placement or takeover, with a budget for usable rows. */
export const useThreadOpeningReveal = ({
  viewKey,
  trace,
  opensAtLatest,
  waitsForUnread = false,
  placingUnread,
  onDeadline,
  rows,
  foldedIds,
  indexOffset = 0,
  scrollRef,
  readerTookOver,
  scrollOffset,
  contentSize,
  viewportSize,
  rangeEnd,
  readerScrolled,
}: ThreadOpeningRevealOptions): boolean => {
  const [revealed, setRevealed] = useViewScopedState(
    viewKey,
    () => !opensAtLatest && !waitsForUnread
  );
  const expired = useViewScopedFlag(viewKey);

  const lastTileIndex = useMemo(
    () =>
      revealed
        ? -1
        : rows.findLastIndex(
            (row) => !reactionOrEditEvent(row) && !foldedIds?.has(row.getId() ?? '')
          ),
    [revealed, rows, foldedIds]
  );
  const hasRows = lastTileIndex >= 0;
  // Sample the current rows and DOM, before a deadline callback can release the opening.
  const reveal = useLatestRef((timedOut: boolean, readyAtEnd?: boolean) => {
    const openingActive = !!trace && !readerTookOver();
    if (timedOut && (!hasRows || onDeadline?.())) return;
    trace?.('reveal', scrollRef.current, {
      rowCount: rows.length,
      openingActive,
      timedOut,
      readyAtEnd,
    });
    setRevealed(true);
  });
  useLayoutEffect(() => {
    if (revealed) return;
    const scrollArea = scrollRef.current;
    const atEnd =
      opensAtLatest &&
      !!scrollArea &&
      lastTileIndex >= 0 &&
      scrollArea.scrollHeight - scrollArea.clientHeight - scrollArea.scrollTop <= 1 &&
      !!scrollArea.querySelector(`[data-index="${lastTileIndex + indexOffset}"]`);
    if (atEnd || placingUnread === false || readerTookOver()) reveal.current(false, atEnd);
    else if (expired.current.value) reveal.current(true);
  }, [
    viewKey,
    opensAtLatest,
    waitsForUnread,
    placingUnread,
    revealed,
    rows.length,
    lastTileIndex,
    indexOffset,
    scrollRef,
    scrollOffset,
    contentSize,
    viewportSize,
    rangeEnd,
    readerScrolled,
    readerTookOver,
    reveal,
    expired,
  ]);

  useEffect(() => {
    if (revealed || !hasRows) return undefined;
    const timer = setTimeout(() => {
      if (expired.current.viewKey !== viewKey) return;
      expired.current.value = true;
      reveal.current(true);
    }, THREAD_REVEAL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [expired, hasRows, reveal, revealed, viewKey]);

  return !revealed;
};
