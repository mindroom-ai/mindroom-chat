import { type RefObject, useEffect, useLayoutEffect, useMemo } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { ThreadViewportTrace } from './threadViewportTrace';
import { reactionOrEditEvent } from '../matrix/room';
import { useViewScopedFlag, useViewScopedState } from './roomTimelineViewScope';

/** The longest a thread's rows stay hidden while it opens, whatever holds them back. */
export const THREAD_REVEAL_AFTER_MS = 1_500;

type ThreadOpeningRevealOptions = {
  /** The view shown: the room and its open thread. */
  viewKey: string;
  trace?: ThreadViewportTrace;
  /** Whether the open thread opens at its newest reply (no target event). */
  opensAtLatest: boolean;
  waitingToLand?: boolean;
  /** Return true if choosing the opening needs another render before reveal. */
  onDeadline?: () => boolean;
  /** The rows of the thread's virtual list. */
  rows: readonly MatrixEvent[];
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

/**
 * Whether an opening thread keeps its rows hidden. A thread that opens at its newest reply renders
 * the rows the client already holds (the root and the newest replies) before its open pins them
 * to the bottom, and on a long thread they would paint at the top and jump there a moment later.
 * The rows stay hidden until the view first rests at the end of its scroll range with the list's
 * last tile mounted (the virtual list can still hold the rows of the scroll position before the
 * pin), checked after changes to rows or scroll geometry, after the pins; or the reader takes over; or
 * THREAD_REVEAL_AFTER_MS pass. Once shown, they stay shown for the view. The last tile is the last
 * row's that is not an edit or a reaction: those have no tile once they measure to no height
 * (renderTimelineTiles), and a streamed reply leaves its edits at the end of the list.
 */
export const useThreadOpeningReveal = ({
  viewKey,
  trace,
  opensAtLatest,
  waitingToLand,
  onDeadline,
  rows,
  indexOffset = 0,
  scrollRef,
  readerTookOver,
  scrollOffset,
  contentSize,
  viewportSize,
  rangeEnd,
  readerScrolled,
}: ThreadOpeningRevealOptions): boolean => {
  const [revealed, setRevealed] = useViewScopedState(viewKey, () => !opensAtLatest);
  const expired = useViewScopedFlag(viewKey);
  const reveal = useLatestRef((timedOut: boolean, readyAtEnd?: boolean) => {
    if (timedOut && onDeadline?.()) return;
    trace?.('reveal', scrollRef.current, {
      rowCount: rows.length,
      openingActive: !readerTookOver(),
      timedOut,
      readyAtEnd,
    });
    setRevealed(true);
  });
  const lastTileIndex = useMemo(
    () => (revealed ? -1 : rows.findLastIndex((row) => !reactionOrEditEvent(row))),
    [revealed, rows]
  );
  useLayoutEffect(() => {
    if (revealed || rows.length === 0) return;
    const scrollArea = scrollRef.current;
    const atEnd =
      !waitingToLand &&
      !!scrollArea &&
      lastTileIndex >= 0 &&
      scrollArea.scrollHeight - scrollArea.clientHeight - scrollArea.scrollTop <= 1 &&
      !!scrollArea.querySelector(`[data-index="${lastTileIndex + indexOffset}"]`);
    if (atEnd || readerTookOver()) reveal.current(false, atEnd);
    else if (expired.current.value) reveal.current(true);
  }, [
    viewKey,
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
    waitingToLand,
  ]);

  useEffect(() => {
    if (revealed) return undefined;
    const timer = setTimeout(() => {
      if (expired.current.viewKey !== viewKey) return;
      expired.current.value = true;
      reveal.current(true);
    }, THREAD_REVEAL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [revealed, reveal, expired, viewKey]);

  return !revealed;
};
