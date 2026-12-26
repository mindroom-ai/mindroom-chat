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
import {
  Direction,
  ThreadEvent,
  type EventTimeline,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import type { Virtualizer } from '@tanstack/react-virtual';
import { firstThreadWindowEventIndex } from './threadScrollRange';
import { useVirtualPaginator, type ItemRange } from './useVirtualPaginator';
import { useLiveEventRemove } from '../event-store/timeline/roomLiveEventArrive';
import {
  anchorTimelineWindow,
  needsRoomAuditKey,
  resolveTimelineWindow,
  sameTimelines,
  sameTimelineWindow,
  type RecalibrateFilterOpts,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import { getRenderableEvents } from '../event-store/timeline/roomTimelineEvents';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import { shouldAutoPaginateThreadBack } from '../event-store/threads/threadRenderUtils';
import { countCacheProbe } from '../event-store/cache/cacheProbe';
import {
  ROOM_TIMELINE_INTERACTIVE_BATCH_SIZE,
  THREAD_BACK_AUTO_PAGINATE_TRIGGER_ROWS,
} from '../event-store/cache/preloadSettings';
import { useLatestRef } from '../lib/hooks/useLatestRef';

/**
 * The window of room rows the timeline mounts and how it moves: widened and paged by the reader's
 * scrolling, kept at the newest row, and closed up when a row leaves the room's timeline. A
 * thread's older rows page in as the reader nears its top.
 */

type SetTimeline = Dispatch<SetStateAction<Timeline>>;

const roomPageEdge = (edge: EventTimeline | undefined, direction: Direction) =>
  edge?.getPaginationToken(direction) ?? edge?.getNeighbouringTimeline(direction);

/** A displayed edge can have already-linked SDK rows beyond it, even without a token. */
export const canPageRoom = (edge: EventTimeline | undefined, direction: Direction): boolean =>
  roomPageEdge(edge, direction) != null;

/** Commit the shown window once: initial pin, surviving edges, and fold widening. */
export const useCommitRoomWindow = (
  shown: Timeline,
  rows: MatrixEvent[],
  range: ItemRange | undefined,
  liveLinked: boolean,
  classic: boolean,
  setTimeline: SetTimeline
) => {
  useLayoutEffect(() => {
    if (!range) return;
    const window = anchorTimelineWindow(rows, range, liveLinked, classic);
    // Reserve only audits already present when this live window first opens. Backfilled rows
    // never take its first anchor, even when they decrypt after it opens.
    const awaiting =
      shown.window.awaitingAudits ??
      (!shown.window.anchors.length && window.followEnd
        ? shown.linkedTimelines.flatMap((part) => part.getEvents())
        : []);
    const awaitingAudits = awaiting.filter(needsRoomAuditKey);
    if (awaitingAudits.length) window.awaitingAudits = awaitingAudits;
    if (sameTimelineWindow(shown.window, window)) return;
    setTimeline((current) =>
      current.window === shown.window &&
      sameTimelines(current.linkedTimelines, shown.linkedTimelines)
        ? { ...current, window }
        : current
    );
  }, [classic, liveLinked, range, rows, setTimeline, shown]);
};

/**
 * Shows the chain a limited sync's relink rebuilt, unless it holds no row: a server can mark a
 * room's timeline limited for events the view hides (a member's new name while membership changes
 * are hidden), and the new live timeline alone then shows nothing. The view keeps its rows while
 * one page of history links the new live timeline to them, then shows the chain rebuilt again.
 */
export const useRelinkKeepingRows = ({
  alive,
  mx,
  filterOptsRef,
  rebuildTimeline,
  setTimeline,
}: {
  alive: () => boolean;
  mx: MatrixClient;
  filterOptsRef: MutableRefObject<RecalibrateFilterOpts>;
  rebuildTimeline: () => Timeline;
  setTimeline: SetTimeline;
}): SetTimeline =>
  useCallback(
    (next) => {
      const first = typeof next === 'function' ? undefined : next.linkedTimelines[0];
      if (typeof next === 'function' || !first?.getPaginationToken(Direction.Backward)) {
        setTimeline(next);
        return;
      }
      const { room, ...filters } = filterOptsRef.current;
      const rows = getRenderableEvents(
        next.linkedTimelines,
        room,
        undefined,
        filters.ignoredUsersSet,
        filters.showHiddenEvents,
        filters.hideMembershipEvents,
        filters.hideNickAvatarEvents,
        filters.showThreadRepliesInRoom
      );
      if (rows.length > 0) {
        setTimeline(next);
        return;
      }
      void mx
        .paginateEventTimeline(first, {
          backwards: true,
          limit: ROOM_TIMELINE_INTERACTIVE_BATCH_SIZE,
        })
        .catch(() => false)
        .then(() => {
          if (alive()) setTimeline(rebuildTimeline());
        });
    },
    [alive, filterOptsRef, mx, rebuildTimeline, setTimeline]
  );

/**
 * Calls `onDeleted` when one of the room's threads goes away while the room (not a thread) is
 * shown. The SDK edits the room's timeline in place for it, without a timeline event: it takes
 * the thread off the root and its replies, and a root may leave the timeline with it.
 */
export const useRoomThreadDeleted = (room: Room, onDeleted: () => void) => {
  useEffect(() => {
    room.on(ThreadEvent.Delete, onDeleted);
    return () => {
      room.removeListener(ThreadEvent.Delete, onDeleted);
    };
  }, [room, onDeleted]);
};

/** Removals during a back page repaint at settlement, after its rows are decrypted. */
export const useRoomRowRemoval = (
  room: Room,
  timeline: Timeline,
  paginatingBackRef: MutableRefObject<boolean>,
  removedDuringBackRef: MutableRefObject<boolean>,
  repaint: () => void
) => {
  useLiveEventRemove(room, (_event, removedFrom) => {
    if (!removedFrom || !timeline.linkedTimelines.includes(removedFrom)) return;
    if (paginatingBackRef.current) removedDuringBackRef.current = true;
    else repaint();
  });
};

/** The ID of the event at the end of the loaded chain that a page towards `back` adds to. */
const loadedEdgeEventId = (timeline: EventTimeline, back: boolean): string | undefined => {
  const chain = getLinkedTimelines(timeline);
  const events = (back ? chain[0] : chain.at(-1))?.getEvents();
  return (back ? events?.[0] : events?.at(-1))?.getId();
};

/**
 * The paginator of the room's window. Upstream `anchorTo: 'end'` keeps the rows on screen in
 * place when older rows mount above the reader, and reaching either end of the window loads more
 * of the room. The paginator counts projected rows; `loadedRangeOfRef` maps them back to
 * loaded rows so the next window can be stored as message anchors.
 */
export const useRoomWindowPaginator = (o: {
  alive: () => boolean;
  roomRows: MatrixEvent[];
  loadedRows: MatrixEvent[];
  timeline: Timeline;
  liveTimelineLinked: boolean;
  classic?: boolean;
  roomRowsRef: MutableRefObject<MatrixEvent[]>;
  activeTimelineRange: ItemRange;
  activeRangeRef: MutableRefObject<ItemRange>;
  getPinnedRange?: () => ItemRange | undefined;
  /** The loaded rows that a window of the room's rows stands for. */
  loadedRangeOfRef: MutableRefObject<(rowRange: ItemRange) => ItemRange>;
  firstRoomTimelineRef: MutableRefObject<EventTimeline | undefined>;
  lastRoomTimelineRef: MutableRefObject<EventTimeline | undefined>;
  scrollRef: MutableRefObject<HTMLElement | null>;
  setTimeline: SetTimeline;
  paginateRoom: (back: boolean) => Promise<void>;
  suppressFocusPaginationRef: MutableRefObject<boolean>;
  windowLimit: number;
  getScrollElement: () => HTMLElement | null;
  deferAutomaticPagination: (retry: () => boolean) => boolean;
  /** Pages a screen ahead of the reader; see `useVirtualPaginator`. */
  readAhead: boolean;
}) => {
  const {
    alive,
    activeRangeRef,
    loadedRangeOfRef,
    firstRoomTimelineRef,
    lastRoomTimelineRef,
    scrollRef,
    setTimeline,
    paginateRoom,
    roomRowsRef,
    suppressFocusPaginationRef,
  } = o;
  const { loadedRows, timeline, liveTimelineLinked, classic, windowLimit } = o;
  const handleRoomRangeChange = (next: ItemRange, pagedFrom?: ItemRange) => {
    const loadedRangeOf = loadedRangeOfRef.current;
    const measured = pagedFrom && next.end > pagedFrom.end ? loadedRangeOf(pagedFrom) : undefined;
    const window = anchorTimelineWindow(
      loadedRows,
      loadedRangeOf(next),
      liveTimelineLinked,
      classic
    );
    setTimeline((current) => {
      if (!measured) return { ...current, window };
      if (sameTimelines(current.linkedTimelines, timeline.linkedTimelines)) {
        if (sameTimelineWindow(current.window, timeline.window)) return { ...current, window };
        const range = resolveTimelineWindow(
          current.window,
          loadedRows,
          liveTimelineLinked,
          windowLimit,
          classic
        );
        if (range.start === measured.start && range.end === measured.end)
          return { ...current, window };
      }
      // Still commit a render so the rejected step releases the paginator's latch.
      return { ...current };
    });
  };
  const getRoomRowElement = useCallback(
    (index: number) =>
      scrollRef.current?.querySelector<HTMLElement>(
        `[data-room-row-index="${index - activeRangeRef.current.start}"]`
      ) ?? undefined,
    [activeRangeRef, scrollRef]
  );
  // A page that moves the room's back token but adds no rows (the server only moved its token,
  // or reached the room's start) leaves the window as it was: nothing else would show the room's
  // start or drop the sentinel, and the paginator, which follows window changes, would not ask
  // again while it stays in view. Each such page renders again and checks the sentinel once more.
  // So does a page that loaded events and left its token: a page from the cache that has no
  // token of its own keeps the room's, and its events can all go into the closed fold the rows
  // start with, which stays one row.
  // So does a page whose chain a limited sync replaced while it ran: the page asked for the new
  // chain meanwhile waited for it instead of running, and the new chain may hold only hidden
  // events, which leaves the room blank.
  // A page of newer events that adds no row to the room's rows leaves the window as it was, too:
  // one that only moved the room's forward token, or one whose events all went into the closed
  // fold the rows end with, which stays one row. Its sentinel is checked once more as well.
  // A page without progress or a change of chain is not retried by itself.
  const [settledRoomPage, setSettledRoomPage] = useState<{
    rowsBefore: number;
    recheck: boolean;
  }>();
  // A back page shows its rows before it settles (it still saves them, and the Classic view
  // looks for cached thread replies), and a request made meanwhile joins it. The page's own
  // request answers for it: when one joined, the paginator looks at the sentinel again once the
  // page settles, whatever the page added, since those rows can leave the sentinel in view.
  const backPageRef = useRef<{ page: Promise<void>; joined: boolean }>(undefined);
  const handleRoomPaginationEnd = useCallback(
    (back: boolean) => {
      const edge = back ? firstRoomTimelineRef.current : lastRoomTimelineRef.current;
      const direction = back ? Direction.Backward : Direction.Forward;
      const tokenBefore = edge?.getPaginationToken(direction);
      const edgeEventBefore = edge && loadedEdgeEventId(edge, back);
      // A live reset can change the forward edge while leaving a back page's edge untouched.
      const tail = back ? lastRoomTimelineRef.current : undefined;
      const forwardEdgeBefore = roomPageEdge(tail, Direction.Forward);
      const rowsBefore = roomRowsRef.current.length;
      const page = paginateRoom(back);
      if (back && backPageRef.current?.page === page) {
        backPageRef.current.joined = true;
        return;
      }
      const backPage = back ? { page, joined: false } : undefined;
      if (backPage) backPageRef.current = backPage;
      void page.then(() => {
        if (!edge || !alive()) return;
        const progressed =
          edge.getPaginationToken(direction) !== tokenBefore ||
          loadedEdgeEventId(edge, back) !== edgeEventBefore ||
          roomPageEdge(tail, Direction.Forward) !== forwardEdgeBefore;
        if (!back) {
          if (progressed) setSettledRoomPage({ rowsBefore, recheck: true });
          return;
        }
        const shown = firstRoomTimelineRef.current;
        const chainReplaced = !!shown && !getLinkedTimelines(shown).includes(edge);
        const joined = !!backPage?.joined;
        if (!chainReplaced && !progressed && !joined) return;
        setSettledRoomPage({
          rowsBefore: joined ? roomRowsRef.current.length : rowsBefore,
          recheck: chainReplaced,
        });
      });
    },
    [alive, firstRoomTimelineRef, lastRoomTimelineRef, paginateRoom, roomRowsRef]
  );
  const shouldSuppressPagination = useCallback(
    () => suppressFocusPaginationRef.current,
    [suppressFocusPaginationRef]
  );
  const paginator = useVirtualPaginator({
    getPinnedRange: o.getPinnedRange,
    count: o.roomRows.length,
    range: o.activeTimelineRange,
    stepRevision: timeline,
    forwardEdge: lastRoomTimelineRef.current,
    onRangeChange: handleRoomRangeChange,
    limit: o.windowLimit,
    getScrollElement: o.getScrollElement,
    getItemElement: getRoomRowElement,
    onEnd: handleRoomPaginationEnd,
    shouldSuppressPagination,
    deferAutomaticPagination: o.deferAutomaticPagination,
    readAhead: o.readAhead,
    externalBackwardScrollRestore: true,
  });
  return {
    paginator,
    settledRoomPage,
    getRoomRowElement,
  };
};

/**
 * A page that added no row to the room's rows, or a back page that went to a chain the room no
 * longer shows, asks the paginator again; one with rows moved the window.
 */
export const useRetryAfterPageWithoutRows = (
  settledRoomPage: { rowsBefore: number; recheck: boolean } | undefined,
  roomRowsRef: MutableRefObject<MatrixEvent[]>,
  retryPagination: () => void
) => {
  useLayoutEffect(() => {
    if (!settledRoomPage) return;
    // A page that added rows moved the window, and the paginator carries on from there.
    if (settledRoomPage.recheck || roomRowsRef.current.length === settledRoomPage.rowsBefore)
      retryPagination();
  }, [retryPagination, settledRoomPage, roomRowsRef]);
};

/**
 * Scrolling near the top of a thread's loaded rows asks for older ones. It follows the reader's
 * scrolling: a page that added nothing must not ask again by itself.
 */
export const useThreadAutoPaginateBack = ({
  scrollElement,
  virtualizerRef,
  ...state
}: {
  scrollElement: HTMLElement | null;
  virtualizerRef: MutableRefObject<Virtualizer<HTMLDivElement, Element>>;
  threadId: string | undefined;
  paginatingBack: boolean;
  showLoadOlder: boolean;
  hasUserScrollIntent: boolean;
  readerTookOver: () => boolean;
  allowShortWheel: boolean;
  leadingOffset?: number;
  paginateBack: () => Promise<unknown>;
}) => {
  const { threadId } = state;
  const autoPaginateRef = useLatestRef(state);
  useEffect(() => {
    if (!scrollElement || !threadId) return undefined;
    const checkTop = (event: Event) => {
      const wheel = event.type === 'wheel' ? (event as WheelEvent) : undefined;
      if (wheel?.ctrlKey) return; // Pinch zoom is handled at the window.
      const current = autoPaginateRef.current;
      const offset = current.leadingOffset ?? 0;
      // An accepted page can release Latest but add no rows or scroll event.
      const hasUserScrollIntent =
        (current.hasUserScrollIntent && current.readerTookOver()) ||
        (current.allowShortWheel &&
          !!wheel &&
          wheel.deltaY < 0 &&
          scrollElement.scrollHeight <= scrollElement.clientHeight);
      const shouldPaginate = shouldAutoPaginateThreadBack({
        threadId: current.threadId,
        firstRenderedIndex: firstThreadWindowEventIndex(virtualizerRef.current, offset),
        paginatingBack: current.paginatingBack,
        showLoadOlder: current.showLoadOlder,
        hasUserScrollIntent,
        triggerRows: THREAD_BACK_AUTO_PAGINATE_TRIGGER_ROWS,
      });
      if (!shouldPaginate) return;
      // The probe tells this trigger apart from the open's own history pages.
      countCacheProbe('threadAutoPaginateBackFired');
      void current.paginateBack();
    };
    // At the very top a turn of the wheel or a drag moves nothing and fires no scroll event, so
    // those count as the reader's scrolling too.
    const events = ['scroll', 'wheel', 'touchmove'] as const;
    events.forEach((type) => scrollElement.addEventListener(type, checkTop, { passive: true }));
    return () => events.forEach((type) => scrollElement.removeEventListener(type, checkTop));
  }, [autoPaginateRef, scrollElement, threadId, virtualizerRef]);
};
