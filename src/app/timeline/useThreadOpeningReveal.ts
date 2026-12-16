import { type RefObject, useEffect, useLayoutEffect, useMemo } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { reactionOrEditEvent } from '../matrix/room';
import { useViewScopedFlag, useViewScopedState } from './roomTimelineViewScope';
import { useLatestRef } from '../lib/hooks/useLatestRef';

/** The longest a thread's rows stay hidden while it opens, whatever holds them back. */
export const THREAD_REVEAL_AFTER_MS = 1_500;

type ThreadOpeningRevealOptions = {
  /** The view shown: the room and its open thread. */
  viewKey: string;
  /** Whether the open thread opens at its newest reply (no target event). */
  opensAtLatest: boolean;
  /** Pending evidence or an unread target being placed by the same opening owner. */
  waitsForUnread?: boolean;
  /** Resolve the available history at the existing reveal deadline. True means render the choice. */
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
  opensAtLatest,
  waitsForUnread = false,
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
  const [revealed, setRevealed] = useViewScopedState(
    viewKey,
    () => !opensAtLatest && !waitsForUnread
  );
  const expired = useViewScopedFlag(viewKey);

  const lastTileIndex = useMemo(
    () => (revealed ? -1 : rows.findLastIndex((row) => !reactionOrEditEvent(row))),
    [revealed, rows]
  );
  const revealAfterDeadline = useLatestRef(() => {
    // With no usable rows, only the loading UI is visible. Keep placement available for the
    // first useful history, using the already-expired budget rather than starting a new timer.
    if (!onDeadline || (lastTileIndex >= 0 && !onDeadline())) setRevealed(true);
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
    if (atEnd || readerTookOver()) setRevealed(true);
    else if (expired.current.value) revealAfterDeadline.current();
  }, [
    viewKey,
    opensAtLatest,
    waitsForUnread,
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
    setRevealed,
    revealAfterDeadline,
    expired,
  ]);

  useEffect(() => {
    if (revealed) return undefined;
    const timer = setTimeout(() => {
      expired.current.value = true;
      revealAfterDeadline.current();
    }, THREAD_REVEAL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [expired, revealAfterDeadline, revealed, setRevealed]);

  return !revealed;
};
