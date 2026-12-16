import { type RefObject, useEffect, useLayoutEffect, useMemo } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { reactionOrEditEvent } from '../matrix/room';
import { useViewScopedFlag, useViewScopedState } from './roomTimelineViewScope';
import { useLatestRef } from '../lib/hooks/useLatestRef';

/** The budget for deciding how to present the available thread history. */
export const THREAD_REVEAL_AFTER_MS = 1_500;

type ThreadOpeningRevealOptions = {
  /** The view shown: the room and its open thread. */
  viewKey: string;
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
  const revealAfterDeadline = useLatestRef(() => {
    if (hasRows && !onDeadline?.()) setRevealed(true);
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
    if (atEnd || placingUnread === false || readerTookOver()) setRevealed(true);
    else if (expired.current.value) revealAfterDeadline.current();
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
    setRevealed,
    revealAfterDeadline,
    expired,
  ]);

  useEffect(() => {
    if (revealed || !hasRows) return undefined;
    const timer = setTimeout(() => {
      expired.current.value = true;
      revealAfterDeadline.current();
    }, THREAD_REVEAL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [expired, hasRows, revealAfterDeadline, revealed, setRevealed]);

  return !revealed;
};
