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
import {
  useVirtualPaginator,
  type ItemRange,
  type RetryPaginationOptions,
} from './useVirtualPaginator';
import { getHistoryReplyCount } from '../event-store/timeline/classicHistoryReplies';
import { useLiveEventRemove } from '../event-store/timeline/roomLiveEventArrive';
import {
  anchorTimelineWindow,
  committedTimelineWindow,
  repaintTimelineRows,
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
import { isSilentRunAuditCandidate } from '../matrix/protocol/silentScheduleRun';

/**
 * The room timeline mounts a window bounded by message anchors. Scrolling can widen it or page in
 * more history, and its trailing edge follows new messages only when the window reaches live.
 * A thread's older rows page in as the reader nears its top.
 */

type SetTimeline = Dispatch<SetStateAction<Timeline>>;
type SettledRoomPage = { rowsBefore: number; forceRetry?: Direction };

const roomPageEdge = (edge: EventTimeline | undefined, direction: Direction) =>
  edge?.getPaginationToken(direction) ?? edge?.getNeighbouringTimeline(direction);

/** A displayed edge can have already-linked SDK rows beyond it, even without a token. */
export const canPageRoom = (edge: EventTimeline | undefined, direction: Direction): boolean =>
  roomPageEdge(edge, direction) != null;

const needsRoomAuditKey = (row: MatrixEvent): boolean =>
  isSilentRunAuditCandidate(row.event) &&
  row.isEncrypted() &&
  (!row.getClearContent() || row.isDecryptionFailure());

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
    const previous = committedTimelineWindow(shown.window);
    // Like the old live window, reveal audits waiting for keys at open, not backfilled audits.
    // A page chooses a new boundary, so it does not inherit the opening exception.
    const awaiting =
      previous.awaitingAudits ??
      (!previous.anchors.length && window.followEnd
        ? shown.linkedTimelines.flatMap((part) => part.getEvents())
        : []);
    const awaitingAudits = awaiting.filter(needsRoomAuditKey);
    if (awaitingAudits.length) window.awaitingAudits = awaitingAudits;
    if (sameTimelineWindow(shown.window, window)) return;
    const { liveAppend } = shown.window;
    if (
      liveAppend &&
      window.followEnd &&
      previous.classic === window.classic &&
      previous.anchors.length > 0 &&
      previous.anchors.length < window.anchors.length &&
      previous.anchors.every((row, index) => row === window.anchors[index])
    ) {
      // These rows already rendered. Save survivors for the next resolution without a repaint.
      liveAppend.current = window;
      return;
    }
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
    loadedRows,
    timeline,
    liveTimelineLinked,
    classic,
    windowLimit,
  } = o;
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
      return repaintTimelineRows(current);
    });
  };
  const getRoomRowElement = useCallback(
    (index: number) =>
      scrollRef.current?.querySelector<HTMLElement>(
        `[data-room-row-index="${index - activeRangeRef.current.start}"]`
      ) ?? undefined,
    [activeRangeRef, scrollRef]
  );
  // Recheck a visible sentinel after a token-only page, a page entirely inside a closed fold,
  // or a limited sync that replaced the chain while a back page was running.
  // A forward page keeps its old end anchor until the paginator widens the mounted window.
  const [settledRoomPage, setSettledRoomPage] = useState<SettledRoomPage>();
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
      const repliesBefore = edge && getHistoryReplyCount(edge);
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
          getHistoryReplyCount(edge) !== repliesBefore ||
          roomPageEdge(tail, Direction.Forward) !== forwardEdgeBefore;
        const shown = (back ? firstRoomTimelineRef : lastRoomTimelineRef).current;
        const sameChain = !!shown && getLinkedTimelines(shown).includes(edge);
        if (!back) {
          if (sameChain && progressed) setSettledRoomPage({ rowsBefore, forceRetry: direction });
          return;
        }
        const chainReplaced = !!shown && !sameChain;
        const joined = !!backPage?.joined;
        if (!chainReplaced && !progressed && !joined) return;
        setSettledRoomPage({
          rowsBefore: joined ? roomRowsRef.current.length : rowsBefore,
          forceRetry: chainReplaced ? direction : undefined,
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

/** Recheck after the page renders if automatic pagination could not follow a range change. */
export const useRetryAfterPageWithoutRows = (
  settledRoomPage: SettledRoomPage | undefined,
  roomRowsRef: MutableRefObject<MatrixEvent[]>,
  retryPagination: (opts?: RetryPaginationOptions) => void
) => {
  useLayoutEffect(() => {
    if (!settledRoomPage) return;
    const { forceRetry, rowsBefore } = settledRoomPage;
    if (forceRetry || roomRowsRef.current.length === rowsBefore)
      retryPagination(forceRetry === Direction.Forward ? { preferForward: true } : undefined);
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
