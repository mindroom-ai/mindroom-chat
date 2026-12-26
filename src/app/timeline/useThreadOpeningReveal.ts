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
  /** Whether the saved reading place is still pending. */
  restoringPlace?: boolean;
  /** The rows of the thread's virtual list. */
  rows: readonly MatrixEvent[];
  /** Leading non-event virtual items before the thread's rows. */
  indexOffset?: number;
  scrollRef: RefObject<HTMLElement | null>;
  /** Whether the reader took the position over: a gesture, a jump, a request for older history. */
  readerTookOver: () => boolean;
  /** Synchronously place the view before an untouched opening reveals at the end. */
  beforeReveal?: () => void;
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
 * (renderTimelineTiles), and a streamed reply leaves its edits at the end of the list. A saved
 * place instead keeps the rows hidden until the restore clears or the reader scrolls.
 */
export const useThreadOpeningReveal = ({
  viewKey,
  trace,
  opensAtLatest,
  restoringPlace,
  rows,
  indexOffset = 0,
  scrollRef,
  readerTookOver,
  beforeReveal,
  scrollOffset,
  contentSize,
  viewportSize,
  rangeEnd,
  readerScrolled,
}: ThreadOpeningRevealOptions): boolean => {
  const [waitingFor, setWaitingFor] = useViewScopedState<'latest' | 'place' | null>(viewKey, () =>
    restoringPlace ? 'place' : opensAtLatest ? 'latest' : null
  );
  const revealed = waitingFor === null;
  // The existing deadline samples the rows and DOM that are present when it fires.
  const reportReveal = useLatestRef(
    (expectedView: string, timedOut: boolean, readyAtEnd?: boolean) => {
      if (!trace || expectedView !== viewKey) return;
      trace('reveal', scrollRef.current, {
        rowCount: rows.length,
        openingActive: waitingFor === 'place' ? !readerScrolled : !readerTookOver(),
        timedOut,
        readyAtEnd,
      });
    }
  );

  const beforeRevealRef = useLatestRef(beforeReveal);
  const didReveal = useViewScopedFlag(viewKey);
  const lastTileIndex = useMemo(
    () => (waitingFor === 'latest' ? rows.findLastIndex((row) => !reactionOrEditEvent(row)) : -1),
    [waitingFor, rows]
  );
  useLayoutEffect(() => {
    if (revealed || didReveal.current.value || (waitingFor === 'latest' && rows.length === 0))
      return;
    const scrollArea = scrollRef.current;
    const atEnd =
      !!scrollArea &&
      lastTileIndex >= 0 &&
      scrollArea.scrollHeight - scrollArea.clientHeight - scrollArea.scrollTop <= 1 &&
      !!scrollArea.querySelector(`[data-index="${lastTileIndex + indexOffset}"]`);
    const tookOver = waitingFor === 'place' ? readerScrolled : readerTookOver();
    if (atEnd || tookOver || (waitingFor === 'place' && !restoringPlace)) {
      didReveal.current.value = true;
      reportReveal.current(viewKey, false, atEnd);
      if (atEnd && !tookOver) beforeRevealRef.current?.();
      setWaitingFor(null);
    }
  }, [
    viewKey,
    revealed,
    waitingFor,
    restoringPlace,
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
    beforeRevealRef,
    didReveal,
    reportReveal,
    setWaitingFor,
  ]);

  useEffect(() => {
    if (revealed) return undefined;
    const timer = setTimeout(() => {
      reportReveal.current(viewKey, true);
      setWaitingFor(null);
    }, THREAD_REVEAL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [revealed, reportReveal, setWaitingFor, viewKey]);

  return !revealed;
};
