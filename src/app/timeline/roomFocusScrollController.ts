import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import {
  readScrollPadding,
  type RetryPaginationOptions,
  type ScrollToElement,
  type ScrollToItem,
} from './useVirtualPaginator';
import { scrollToBottom } from '../lib/dom';
import { isLatestAnchorInReach, scrollToLatestEnd } from './roomTimelineScroll';
import { isAtHeldListEnd } from './timelineLiveEnd';
import type { BottomFollowOwner, ScrollToBottomState } from './bottomFollowOwner';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { ThreadTargetCommands } from '../threads/open/threadSessionTypes';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import { getFocusedRoomEventIndex } from '../event-store/timeline/timelinePagination';
import {
  ROOM_FOCUS_OBSERVER_HARD_TIMEOUT_MS,
  ROOM_FOCUS_OBSERVER_IDLE_MS,
  getEventElementById,
  getRoomFocusScrollOptions,
  getRoomFocusScrollToItemOptions,
  setupFocusObserver,
} from '../event-store/timeline/timelineScrollUtils';

/**
 * The scroll moves of the room timeline that the reader does not make, in the room view and in an
 * open thread: the unread marker a room opens at, the jump to a focused event and its highlight,
 * the newest row a thread opens at, a jump target inside an open thread, the bottom-pin requests,
 * the message being edited, and the at-bottom state (Jump to Latest) at the live end.
 */

/** The timeline's focused event: its row is jumped to while `scrollTo`, highlighted while `highlight`. */
export type RoomTimelineFocusItem = {
  eventId?: string;
  index: number;
  scrollTo: boolean;
  highlight: boolean;
  /**
   * How far below the scroll area's top the row starts, to show a place the reader left (the
   * scroll padding the bars over the rows keep is not taken off); without it, the row's place
   * depends on its position in the rows (`getRoomFocusScrollOptions`).
   */
  offset?: number;
};

export interface RoomFocusScrollControllerOptions {
  scrollRef: MutableRefObject<HTMLDivElement | null>;
  scrollThreadToEnd?: (smooth?: boolean) => void;
  setAtBottom: Dispatch<SetStateAction<boolean>>;
  threadId?: string;
  listHeightHeld?: boolean;
  pendingListShrinkPx?: () => number;
  alive: () => boolean;
  atBottomAnchorRef: MutableRefObject<HTMLElement | null>;
  editId?: string;
  focusItem?: RoomTimelineFocusItem;
  focusScrollResetToken: unknown;
  /** Whether the room's newest row is its first, so its latest end is the top (`scrollToLatestEnd`). */
  latestAtTopRef?: MutableRefObject<boolean>;
  threadTargets: ThreadTargetCommands;
  pendingThreadOpenTick: number;
  retryPagination: (opts?: RetryPaginationOptions) => void;
  roomId: string;
  /** Runs before an explicit bottom/top pin writes scrollTop (clears held virtualizer offset). */
  onBottomPin?: () => void;
  ownsHeldOffset?: () => boolean;
  bottomFollow?: BottomFollowOwner;
  scrollThreadEventIntoView?: (eventId: string, align?: 'start' | 'center') => boolean;
  /** The saved row's passive restore projection: null if unmounted, undefined if not projected. */
  getThreadRestoreRow?: (eventId: string) => HTMLElement | null | undefined;
  scrollToBottomRef: MutableRefObject<ScrollToBottomState>;
  /** Cancels any active far-row alignment loop when a live/explicit bottom pin takes over. */
  cancelRowJump?: () => void;
  scrollToElement: ScrollToElement;
  scrollToItem: ScrollToItem;
  setFocusItem: Dispatch<SetStateAction<RoomTimelineFocusItem | undefined>>;
  suppressFocusPaginationRef: MutableRefObject<boolean>;
  threadEventIndexMapRef: MutableRefObject<Map<string, number>>;
  threadFilteredEvents: MatrixEvent[];
  threadFilteredEventsRef: MutableRefObject<MatrixEvent[]>;
  /** The row of each loaded event that a closed fold of the room's rows holds, by event ID. */
  foldedRows?: ReadonlyMap<string, number>;
  threadTimelineTick: number;
  threadFocusDivider?: {
    unreadId: string | undefined;
    canPreserve: () => boolean;
    commitTileSize: (tile: HTMLElement) => void;
  };
  threadUserScrolled?: boolean;
  timelineAtLiveEnd: boolean;
  unreadInfo?: { inLiveTimeline: boolean; readUptoEventId: string; scrollTo?: boolean };
  unreadScrollAnchorIndex?: number;
}

type Options = RoomFocusScrollControllerOptions;

const NOOP = () => undefined;
const ALWAYS_FALSE = () => false;
const EMPTY_EVENTS: MatrixEvent[] = [];
const DEFAULT_BRANCH_OPTIONS = {
  threadTargets: {
    getPending: NOOP,
    queue: NOOP,
    complete: NOOP,
    discard: NOOP,
    advanceAttempt: NOOP,
    wakeRetry: NOOP,
  } satisfies ThreadTargetCommands,
  pendingThreadOpenTick: 0,
  retryPagination: NOOP,
  scrollToItem: ALWAYS_FALSE as ScrollToItem,
  suppressFocusPaginationRef: { current: false } as MutableRefObject<boolean>,
  threadEventIndexMapRef: { current: new Map<string, number>() },
  threadFilteredEvents: EMPTY_EVENTS,
  threadFilteredEventsRef: { current: EMPTY_EVENTS },
  threadTimelineTick: 0,
};

export type RoomFocusScrollControllerInput = Omit<Options, keyof typeof DEFAULT_BRANCH_OPTIONS> &
  Partial<Pick<Options, keyof typeof DEFAULT_BRANCH_OPTIONS>>;

/**
 * What hands the scroll position to the reader. A plain `scroll` is not one: the virtual list
 * moves the position by itself when rows above the view change size.
 */
const READER_GESTURES = ['wheel', 'touchstart', 'touchmove', 'pointerdown', 'keydown'] as const;

/** How long a focus jump waits for its row to show up in the scroll area. */
const ROW_WAIT_MS = ROOM_FOCUS_OBSERVER_HARD_TIMEOUT_MS;

/** A focus item's jump request and highlight last as long as the longest wait and settle. */
const FOCUS_LIFETIME_MS = ROOM_FOCUS_OBSERVER_HARD_TIMEOUT_MS + ROOM_FOCUS_OBSERVER_IDLE_MS;

/** An open thread's jump target gives up once this many attempts found its row unmounted. */
const THREAD_TARGET_ATTEMPTS = 3;

type UnreadMarker = NonNullable<Options['unreadInfo']>;

/** An unread marker the room opened at, its room, and whether aiming at it is over. */
type MarkerOpening = { marker: UnreadMarker; roomId: string; over: boolean };

/** Finish at the live end only if it leaves the unread divider inside the reading band. */
export const settleShortUnreadOpening = (
  root: HTMLElement,
  divider: HTMLElement | null,
  beforeScroll?: () => void
) => {
  if (!divider?.isConnected || !root.contains(divider)) return false;
  const gap = root.scrollHeight - root.clientHeight - root.scrollTop;
  if (gap <= 1) return false;
  const viewTop = root.getBoundingClientRect().top + readScrollPadding(root).top;
  if (divider.getBoundingClientRect().top - gap < viewTop - 1) return false;
  beforeScroll?.();
  scrollToBottom(root, 'instant');
  return true;
};

/**
 * A room with unread rows opens with the row after its read marker at the top. Rows that load
 * above it move that row, so it is aimed at again as they load, until a gesture, a view change,
 * or a short tail settling at the bottom. Returns the callback that ends that aiming. Rows that
 * run newest first have their unread rows above the marker, so they open at their top instead.
 */
const useUnreadMarkerOpening = (o: Options) => {
  const { scrollToItem } = o;
  const openingRef = useRef<MarkerOpening>(undefined);
  useLayoutEffect(() => {
    let opening = openingRef.current;
    if (opening && opening.roomId !== o.roomId) {
      openingRef.current = undefined;
      opening = undefined;
    }
    if (o.threadId && opening) opening.over = true;
    if (o.threadId || !o.unreadInfo?.readUptoEventId || o.latestAtTopRef?.current) return;
    if (!o.unreadInfo.inLiveTimeline || !o.unreadInfo.scrollTo) return;
    if (!opening || opening.marker !== o.unreadInfo) {
      opening = { marker: o.unreadInfo, roomId: o.roomId, over: false };
      openingRef.current = opening;
    }
    if (opening.over || o.unreadScrollAnchorIndex === undefined) return;
    scrollToItem(o.unreadScrollAnchorIndex, {
      behavior: 'instant',
      align: 'start',
      stopInView: true,
    });
  }, [
    o.latestAtTopRef,
    o.roomId,
    scrollToItem,
    o.threadId,
    o.unreadInfo,
    o.unreadScrollAnchorIndex,
  ]);
  return useCallback(() => {
    const opening = openingRef.current;
    if (opening) opening.over = true;
  }, []);
};

/**
 * Waits for the row of `eventId` to show up in `scrollArea`, checking at every change of its
 * subtree. Gives up when `stillWanted` turns false at a change, or after ROW_WAIT_MS. Returns what
 * stops the wait.
 */
const waitForEventRow = (
  scrollArea: HTMLElement,
  eventId: string,
  handlers: {
    stillWanted: () => boolean;
    onRow: (row: HTMLElement) => void;
    onGiveUp: () => void;
  }
): (() => void) => {
  const observer = new MutationObserver(() => {
    if (!handlers.stillWanted()) {
      stop();
      handlers.onGiveUp();
      return;
    }
    const row = getEventElementById(scrollArea, eventId);
    if (!row) return;
    stop();
    handlers.onRow(row);
  });
  const timer = setTimeout(() => {
    stop();
    handlers.onGiveUp();
  }, ROW_WAIT_MS);
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
  };
  observer.observe(scrollArea, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-message-id'],
  });
  return stop;
};

/** What the room focus jump remembers between renders. */
type FocusJumpMemory = {
  /** The room focus whose jump is under way: its row is awaited or settling. */
  jumping?: RoomTimelineFocusItem;
  /** The focus item the previous room had: it never jumps in the room shown now. */
  leftBehind?: RoomTimelineFocusItem;
  /** The room and focus item of the previous render. */
  roomId: string;
  focusItem?: RoomTimelineFocusItem;
};

/**
 * The focused event's row among the room's rows: its own, or the closed fold that holds it.
 * Without either, the row the focus was set at: a focus set as a room loads counts in loaded
 * rows, which are the room's rows only without a closed fold before it.
 */
const focusedRoomRow = (
  rows: MatrixEvent[],
  foldedRows: ReadonlyMap<string, number> | undefined,
  focus: Pick<RoomTimelineFocusItem, 'eventId' | 'index'>
): number =>
  getFocusedRoomEventIndex(
    rows,
    focus.eventId,
    (focus.eventId === undefined ? undefined : foldedRows?.get(focus.eventId)) ?? focus.index
  );

/**
 * Jumps to the focused event in the room view while it asks for a jump (`scrollTo`). Edge
 * pagination pauses for the jump; the paginator moves to the row's index, and once the row is in
 * the DOM it is aimed at again while the rows around it load and measure. Then pagination resumes
 * with the row held in place. Any focus item's jump request and highlight end after
 * FOCUS_LIFETIME_MS.
 */
const useRoomFocusJump = ({
  alive,
  focusItem,
  focusScrollResetToken,
  retryPagination,
  roomId,
  scrollRef,
  scrollToElement,
  scrollToItem,
  setFocusItem,
  suppressFocusPaginationRef,
  threadFilteredEventsRef,
  foldedRows,
  threadId,
}: Options) => {
  const foldedRowsRef = useLatestRef(foldedRows);
  const [memory] = useState<FocusJumpMemory>(() => ({ roomId, focusItem }));
  // In the render that shows another room, before any effect: a focus of the previous room must
  // never land in this one, whether its row is still awaited or its item is still current.
  if (memory.roomId !== roomId) {
    memory.jumping = undefined;
    memory.leftBehind = memory.focusItem;
  }
  memory.roomId = roomId;
  memory.focusItem = focusItem;

  useLayoutEffect(() => {
    const stops: Array<() => void> = [];
    const stopEverything = () => {
      stops.forEach((stop) => stop());
      if (memory.jumping === focusItem) memory.jumping = undefined;
      suppressFocusPaginationRef.current = false;
    };

    if (focusItem && (focusItem.scrollTo || focusItem.highlight)) {
      const lifetime = setTimeout(() => {
        if (!alive()) return;
        setFocusItem((current) =>
          current === focusItem ? { ...focusItem, scrollTo: false, highlight: false } : current
        );
      }, FOCUS_LIFETIME_MS);
      stops.push(() => clearTimeout(lifetime));
    }

    if (threadId || !focusItem?.scrollTo || focusItem === memory.leftBehind) {
      memory.jumping = undefined;
      suppressFocusPaginationRef.current = false;
      return stopEverything;
    }

    const focus = focusItem;
    const rows = threadFilteredEventsRef.current;
    const position = focusedRoomRow(rows, foldedRowsRef.current, focus);
    // `scrollToElement` aligns a row's start below the scroll padding, as it is at each call.
    const { offset } = focus;
    const rowPlacement = () =>
      offset === undefined
        ? getRoomFocusScrollOptions(position, rows.length)
        : {
            behavior: 'instant' as const,
            align: 'start' as const,
            offset: offset - (scrollRef.current ? readScrollPadding(scrollRef.current).top : 0),
          };

    const finish = (resumePagination: boolean) => {
      if (memory.jumping === focus) memory.jumping = undefined;
      suppressFocusPaginationRef.current = false;
      if (resumePagination) retryPagination({ preserveAnchorIndex: position });
    };

    // Aims at the row, then again at every size change of it or the scroll area until they rest.
    const landOn = (row: HTMLElement) => {
      scrollToElement(row, rowPlacement());
      const scrollContainer = scrollRef.current;
      if (!scrollContainer) {
        finish(true);
        return;
      }
      let cancelled = false;
      const endSettle = setupFocusObserver({
        scrollContainer,
        target: row,
        onRecenter: () => {
          scrollToElement(row, rowPlacement());
        },
        onDone: () => {
          if (!cancelled) finish(true);
        },
      });
      stops.push(() => {
        cancelled = true;
        endSettle();
      });
    };

    memory.jumping = focus;
    suppressFocusPaginationRef.current = true;
    scrollToItem(
      position,
      offset === undefined
        ? getRoomFocusScrollToItemOptions(position, rows.length)
        : { ...rowPlacement(), stopInView: false }
    );

    const { eventId } = focus;
    const scrollArea = scrollRef.current;
    const mountedRow = eventId ? getEventElementById(scrollArea, eventId) : null;
    if (mountedRow) {
      landOn(mountedRow);
    } else if (eventId && scrollArea && typeof MutationObserver !== 'undefined') {
      stops.push(
        waitForEventRow(scrollArea, eventId, {
          stillWanted: () => alive() && memory.jumping === focus,
          onRow: landOn,
          onGiveUp: () => finish(false),
        })
      );
    } else {
      finish(false);
    }
    return stopEverything;
  }, [
    alive,
    focusItem,
    focusScrollResetToken,
    foldedRowsRef,
    memory,
    retryPagination,
    scrollRef,
    scrollToElement,
    scrollToItem,
    setFocusItem,
    suppressFocusPaginationRef,
    threadFilteredEventsRef,
    threadId,
  ]);
};

/**
 * Brings the thread session's pending jump target into view in the open thread. A row in the DOM
 * is centred; otherwise the thread's virtual list scrolls toward it and the session tries again on
 * the next frame, until THREAD_TARGET_ATTEMPTS attempts found no row.
 */
const useThreadJumpTarget = (o: Options) => {
  const {
    bottomFollow,
    cancelRowJump,
    getThreadRestoreRow,
    scrollRef,
    scrollToBottomRef,
    scrollThreadEventIntoView,
    scrollToElement,
    setFocusItem,
    threadId,
    threadUserScrolled,
    threadEventIndexMapRef,
    pendingThreadOpenTick,
    threadTimelineTick,
    threadTargets,
  } = o;
  const [placingRestore, setPlacingRestore] = useState<number>();
  const placedRestore = useRef<{
    threadId: string;
    eventId: string;
    restoreOffset: number;
    followRevision?: number;
    pinCount: number;
  }>(undefined);
  const pending = threadTargets.getPending();
  useLayoutEffect(() => {
    const target = threadTargets.getPending();
    if (!target) {
      const saved = placedRestore.current;
      if (!saved) return;
      if (
        saved.threadId !== threadId ||
        threadUserScrolled ||
        saved.followRevision !== bottomFollow?.readRevision() ||
        saved.pinCount !== scrollToBottomRef.current.count ||
        bottomFollow?.canAutoWrite() === false
      ) {
        placedRestore.current = undefined;
        return;
      }
      // The native row was placed, but a delayed audit can still replace it. Reuse the
      // passive target (including its virtual-list retries) only until the reader moves on.
      if (getThreadRestoreRow?.(saved.eventId) !== undefined) {
        placedRestore.current = undefined;
        cancelRowJump?.();
        threadTargets.queue({
          threadId,
          eventId: saved.eventId,
          highlight: false,
          restoreOffset: saved.restoreOffset,
        });
      }
      return;
    }
    placedRestore.current = undefined;
    if (!threadId) return;
    const { requestId, eventId, restoreOffset, align } = target;
    const startsAtTop = align === 'start' || restoreOffset !== undefined;
    if (restoreOffset !== undefined && threadUserScrolled) {
      setPlacingRestore(undefined);
      threadTargets.complete(requestId, false);
      return;
    }
    if (target.threadId !== threadId) {
      setPlacingRestore(undefined);
      threadTargets.discard(requestId);
      return;
    }
    bottomFollow?.disarm();
    const index = threadEventIndexMapRef.current.get(eventId);
    if (index !== undefined && restoreOffset === undefined) {
      setFocusItem({ eventId, index, scrollTo: false, highlight: target.highlight });
    }
    const nativeRow = getEventElementById(scrollRef.current, eventId);
    const row = nativeRow ?? (restoreOffset !== undefined ? getThreadRestoreRow?.(eventId) : null);
    if (row) {
      scrollToElement(row, {
        align: startsAtTop ? 'start' : 'center',
        behavior: 'instant',
        // A wrapped row can shrink enough that the old offset hides it entirely.
        ...(restoreOffset === undefined
          ? { stopInView: !startsAtTop }
          : { offset: restoreOffset <= -row.getBoundingClientRect().height ? 0 : restoreOffset }),
      });
      if (nativeRow && restoreOffset !== undefined && getThreadRestoreRow)
        placedRestore.current = {
          threadId,
          eventId,
          restoreOffset,
          followRevision: bottomFollow?.readRevision(),
          pinCount: scrollToBottomRef.current.count,
        };
    }
    if (row || target.attempts >= THREAD_TARGET_ATTEMPTS) {
      setPlacingRestore(undefined);
      threadTargets.complete(requestId, !!row);
      return;
    }
    if (startsAtTop) {
      if (scrollThreadEventIntoView?.(eventId, 'start') && restoreOffset !== undefined)
        setPlacingRestore(requestId);
    } else scrollThreadEventIntoView?.(eventId);
    threadTargets.advanceAttempt(requestId);
    requestAnimationFrame(() => threadTargets.wakeRetry(requestId));
  }, [
    bottomFollow,
    cancelRowJump,
    getThreadRestoreRow,
    pendingThreadOpenTick,
    threadUserScrolled,
    scrollRef,
    scrollToBottomRef,
    scrollThreadEventIntoView,
    scrollToElement,
    setFocusItem,
    threadEventIndexMapRef,
    threadId,
    threadTargets,
    threadTimelineTick,
  ]);
  // A virtual jump to the row start is provisional, not a reading place to paint.
  return (
    !threadUserScrolled && placingRestore !== undefined && pending?.requestId === placingRestore
  );
};

/** Account only for the new divider inside an already visible focus tile. */
const useThreadFocusDivider = (o: Options) => {
  const anchor = useRef<{
    focus: RoomTimelineFocusItem;
    tile: HTMLElement;
    offset: number;
    scrollTop: number;
    remeasured?: true;
  }>(undefined);
  useLayoutEffect(() => {
    const previous = anchor.current;
    anchor.current = undefined;
    const { threadFocusDivider, focusItem, scrollRef, bottomFollow } = o;
    const eventId = focusItem?.eventId;
    const scroller = scrollRef.current;
    if (
      !threadFocusDivider ||
      !focusItem?.highlight ||
      !eventId ||
      !scroller?.isConnected ||
      !o.alive() ||
      o.threadTargets.getPending() ||
      o.ownsHeldOffset?.() ||
      bottomFollow?.isArmed() ||
      bottomFollow?.canAutoWrite() === false ||
      !threadFocusDivider.canPreserve()
    )
      return;
    const { unreadId } = threadFocusDivider;
    const inserted = unreadId === eventId;
    if (inserted && previous?.focus !== focusItem) return;
    if (!inserted && unreadId !== undefined) {
      const indexes = o.threadEventIndexMapRef.current;
      const dividerIndex = indexes.get(unreadId);
      const targetIndex = indexes.get(eventId);
      // Removing an earlier visible divider already offsets the insertion at the target.
      // The ledger handles changes above the viewport.
      if (dividerIndex === undefined || targetIndex === undefined || dividerIndex <= targetIndex)
        return;
    }
    const row = getEventElementById(scroller, eventId);
    const tile = row?.closest<HTMLElement>('[data-index]');
    if (!row || !tile) return;
    const rect = row.getBoundingClientRect();
    // The virtualizer already accounts for changes above the tile.
    const offset = rect.top - tile.getBoundingClientRect().top;
    const { scrollTop } = scroller;
    if (inserted) {
      // A native scroll or ledger adjustment may have moved the viewport since the snapshot.
      if (previous?.tile !== tile || previous.scrollTop !== scrollTop) return;
      const delta = offset - previous.offset;
      if (delta <= 0) return;
      const roomBelow = scroller.scrollHeight - scroller.clientHeight - scrollTop;
      if (!previous.remeasured && delta > roomBelow) {
        // The tile grew, but later tiles can keep the old scroll range in place.
        // Commit the measured list height before paint instead of waiting for the row observer.
        anchor.current = { ...previous, remeasured: true };
        threadFocusDivider.commitTileSize(tile);
        return;
      }
      scroller.scrollBy({ top: delta, behavior: 'instant' });
      return;
    }
    const view = readableScrollBounds(scroller);
    const fullyReadable = rect.top >= view.top && rect.bottom <= view.bottom;
    // A tall reply aligns at the readable start, with subpixel error.
    const tallAtStart = rect.height > view.bottom - view.top && Math.abs(rect.top - view.top) <= 1;
    if (
      rect.height > 0 &&
      (fullyReadable || tallAtStart) &&
      getComputedStyle(row).visibility !== 'hidden'
    )
      anchor.current = { focus: focusItem, tile, offset, scrollTop };
  });
};

/** How many frames a smooth bottom pin may run before it is finished at once. */
const SMOOTH_PIN_MAX_FRAMES = 60;

/**
 * Finishes a smooth scroll to the end of `scrollArea` that stops short. It aims at the end the area
 * had when it started, so rows that grow while it runs end below it, and any scroll the timeline
 * writes meanwhile stops it (the composer's typing line arriving with the reader's own message
 * does). The reader would be left above the newest row, which then no longer counts them as at the
 * bottom, and nothing would follow the reply. A frame in which it has not moved and is not at the
 * end takes the end at once, as long as `wanted` says the request still holds and nothing moved
 * the area up meanwhile.
 */
const finishSmoothBottomPin = (scrollArea: HTMLElement, wanted: () => boolean) => {
  if (typeof requestAnimationFrame === 'undefined') return;
  let frames = 0;
  let lastTop = Number.NaN;
  const check = () => {
    if (!wanted() || !scrollArea.isConnected) return;
    const below = scrollArea.scrollHeight - scrollArea.clientHeight - scrollArea.scrollTop;
    // At the end, or moved up by something else that owns the position now (a jump).
    if (below <= 1 || scrollArea.scrollTop < lastTop) return;
    if (scrollArea.scrollTop === lastTop || frames >= SMOOTH_PIN_MAX_FRAMES) {
      scrollToBottom(scrollArea, 'instant');
      return;
    }
    lastTop = scrollArea.scrollTop;
    frames += 1;
    requestAnimationFrame(check);
  };
  // The animation starts in the frame after the request.
  requestAnimationFrame(() => requestAnimationFrame(check));
};

/**
 * Applies the shared bottom-pin requests. Every commit compares the request count as it is then
 * with the one the previous commit saw. A new count scrolls
 * the area to its latest end, unless the guard says a gesture of the reader dropped that request. A
 * smooth one to the bottom is finished at once if it stops short, until a newer request or a
 * gesture.
 */
const useBottomPinRequests = (o: Options, endMarkerOpening: () => void) => {
  const seenCountRef = useRef(o.scrollToBottomRef.current.count);
  const bottomFollowRef = useLatestRef(o.bottomFollow);
  useLayoutEffect(() => {
    const request = o.scrollToBottomRef.current;
    const { count, smooth } = request;
    if (count === seenCountRef.current || o.bottomFollow?.canAutoWrite() === false)
      return undefined;
    if (count <= 0 || !(o.bottomFollow?.shouldApply(count) ?? true)) {
      seenCountRef.current = count;
      return undefined;
    }
    const isFooterPin = request.footerPinDeferred !== undefined;
    const applyPin = () => {
      seenCountRef.current = count;
      if (!isFooterPin) {
        endMarkerOpening();
        o.cancelRowJump?.();
      }
      const scrollArea = o.scrollRef.current;
      if (!scrollArea) return;
      const latestAtTop = !!o.latestAtTopRef?.current;
      // A rewrap can ask for a pin just before a later row report holds the old sizer.
      // If measurement already pinned the true end, don't scroll into the temporary blank space.
      if (
        !smooth &&
        !latestAtTop &&
        isAtHeldListEnd(scrollArea, o.listHeightHeld, o.pendingListShrinkPx)
      )
        return;
      o.onBottomPin?.();
      if (o.scrollThreadToEnd && !latestAtTop) {
        o.scrollThreadToEnd(smooth);
        return;
      }
      scrollToLatestEnd(scrollArea, latestAtTop, smooth ? 'smooth' : 'instant');
      if (smooth && !latestAtTop) {
        finishSmoothBottomPin(
          scrollArea,
          () =>
            o.scrollToBottomRef.current.count === count &&
            bottomFollowRef.current?.canAutoWrite() !== false &&
            (bottomFollowRef.current?.shouldApply(count) ?? true)
        );
      }
    };

    if (isFooterPin && o.ownsHeldOffset?.()) {
      request.footerPinDeferred = true;
      return undefined;
    }
    if (isFooterPin && request.footerPinDeferred) {
      const area = o.scrollRef.current;
      let active = true;
      // Core clears its hold, commits synchronously, and only then writes its banked offset.
      // Finish the footer correction after that write rather than inside the release commit.
      queueMicrotask(() => {
        const current = o.scrollToBottomRef.current;
        if (
          !active ||
          !o.alive() ||
          o.scrollRef.current !== area ||
          current.count !== count ||
          current !== request ||
          o.bottomFollow?.canAutoWrite() === false
        )
          return;
        if (!(o.bottomFollow?.shouldApply(count) ?? true)) {
          seenCountRef.current = count;
          return;
        }
        if (!o.ownsHeldOffset?.()) applyPin();
      });
      return () => {
        active = false;
      };
    }
    applyPin();
    return undefined;
  });
};

/** Room gestures end unread-marker tracking. The live-end hook owns thread gestures. */
const useReaderGestures = ({ scrollRef, threadId }: Options, endMarkerOpening: () => void) => {
  const [listening] = useState<{ listeners?: { scrollArea: HTMLElement; detach: () => void } }>({});
  // Checked after every commit: the scroll area can mount after its view (Compact has none).
  useEffect(() => {
    const scrollArea = scrollRef.current;
    const attached = listening.listeners;
    if (!threadId && attached?.scrollArea === scrollArea) return;
    attached?.detach();
    listening.listeners = undefined;
    if (!scrollArea || threadId) return;
    READER_GESTURES.forEach((type) =>
      scrollArea.addEventListener(type, endMarkerOpening, { passive: true })
    );
    listening.listeners = {
      scrollArea,
      detach: () => {
        READER_GESTURES.forEach((type) => scrollArea.removeEventListener(type, endMarkerOpening));
      },
    };
  });
  useEffect(
    () => () => {
      listening.listeners?.detach();
      listening.listeners = undefined;
    },
    [listening]
  );
};

/** Keeps the room focus item's index at its event's row while rows come and go above it. */
const useFocusIndexTracking = (o: Options) => {
  const { setFocusItem } = o;
  useEffect(() => {
    const eventId = o.focusItem?.eventId;
    if (o.threadId || !o.focusItem || !eventId) return;
    const index = focusedRoomRow(o.threadFilteredEvents, o.foldedRows, o.focusItem);
    if (index === o.focusItem.index) return;
    setFocusItem((current) =>
      current?.eventId === eventId && current.index !== index ? { ...current, index } : current
    );
  }, [o.focusItem, o.foldedRows, setFocusItem, o.threadFilteredEvents, o.threadId]);
};

/** Brings the row of the message being edited into view, unless it already shows in full. */
const useEditedRowInView = (o: Options) => {
  const { scrollToElement } = o;
  useEffect(() => {
    if (!o.editId) return;
    const row = getEventElementById(o.scrollRef.current, o.editId);
    if (row) scrollToElement(row, { behavior: 'smooth', align: 'center', stopInView: true });
  }, [o.editId, o.scrollRef, scrollToElement]);
};

/** Jump to Latest shows away from live end and hides once the latest-end anchor is in reach. */
const useLiveEndAtBottom = (o: Options) => {
  const { setAtBottom } = o;
  useEffect(() => {
    if (!o.timelineAtLiveEnd) {
      setAtBottom(false);
      return;
    }
    const anchor = o.atBottomAnchorRef.current;
    const scrollArea = o.scrollRef.current;
    if (
      anchor &&
      scrollArea &&
      isLatestAnchorInReach(anchor, scrollArea, !!o.latestAtTopRef?.current)
    ) {
      setAtBottom(true);
    }
  }, [o.atBottomAnchorRef, o.latestAtTopRef, o.scrollRef, setAtBottom, o.timelineAtLiveEnd]);
};

/**
 * The room timeline's scroll moves for the room view and an open thread. The order of the parts
 * matters: targets take priority before the timeline places its live end.
 */
export const useRoomFocusScrollController = (rawOptions: RoomFocusScrollControllerInput) => {
  const options: Options = { ...DEFAULT_BRANCH_OPTIONS, ...rawOptions };
  const { bottomFollow, focusItem } = options;
  useLayoutEffect(() => {
    if (focusItem?.scrollTo) bottomFollow?.disarm();
  }, [bottomFollow, focusItem]);
  // Before paint.
  const endMarkerOpening = useUnreadMarkerOpening(options);
  useRoomFocusJump(options);
  const placingThreadRestore = useThreadJumpTarget(options);
  useThreadFocusDivider(options);
  useBottomPinRequests(options, endMarkerOpening);
  // After paint.
  useReaderGestures(options, endMarkerOpening);
  useFocusIndexTracking(options);
  useEditedRowInView(options);
  useLiveEndAtBottom(options);
  return { endMarkerOpening, placingThreadRestore };
};
