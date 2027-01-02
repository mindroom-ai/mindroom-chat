import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { Direction, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useAtomValue } from 'jotai';
import { useDebounce } from '../lib/hooks/useDebounce';
import { useDocumentFocusChange } from '../lib/hooks/useDocumentFocusChange';
import {
  getIntersectionObserverEntry,
  useIntersectionObserver,
} from '../lib/hooks/useIntersectionObserver';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isAppWindowFocused } from '../lib/nativeShell';
import {
  markMainTimelineAsRead,
  markRoomAndThreadsAsRead,
  markShownThreadRepliesAsRead,
  markThreadAsRead,
} from '../notifications/readReceipts';
import type { ThreadInitialRenderMode } from '../event-store/threads/threadRenderUtils';
import { getEventTimeline, getRoomUnreadInfo } from '../event-store/timeline/timelinePagination';
import { getFirstLinkedTimeline } from '../event-store/timeline/linkedTimelines';
import {
  getEventElementById,
  TIMELINE_BOTTOM_THRESHOLD_PX,
  TIMELINE_FOLLOW_BOTTOM_THRESHOLD_PX,
} from '../event-store/timeline/timelineScrollUtils';
import { isLatestAnchorInReach } from './roomTimelineScroll';
import { waitForScrollQuiescence } from './scrollQuiescence';
import { useReaderSees } from './useReaderSees';
import { useConversationOutOfSightAtom } from '../navigation/conversationView';

/**
 * How long the bottom anchor must stay out of reach before the view counts as scrolled away, so a
 * short overshoot does not flash Jump to Latest.
 */
const SCROLLED_AWAY_DELAY_MS = 500;

/**
 * How many times the scroll area may come to rest before a jump to the read marker has reached
 * it; after that, the edge observer reads Classic replies when the reader scrolls back down.
 */
const MARKER_JUMP_RESTS = 4;

/**
 * How many times the scroll area may come to rest before the open thread has landed at the end of
 * its scroll range when it is read (on opening, a new reply, an anchor report or coming back to
 * the window; a landing correction can hold the view short of the end for a moment). After the
 * last rest the thread is read with the follow threshold, so a reader who stops just above the
 * end is still read, a few rests later.
 */
const THREAD_LANDING_RESTS = 4;

/**
 * How far below the scroll area's lower edge the latest-end anchor (after the newest reply and
 * the footer padding) may sit once a thread has landed at the end of its scroll range: 1 px, not
 * 0, as at fractional zoom the largest scroll offset can stop a fraction of a pixel short.
 */
const LANDED_PX = 1;

/** Whether the row of `eventId` shows in the scroll area `area`. */
const rowShown = (area: HTMLElement | null | undefined, eventId: string): boolean => {
  const row = getEventElementById(area, eventId);
  if (!area || !row) return false;
  const view = area.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  return rect.bottom > view.top && rect.top < view.bottom;
};

type ReadReceiptControllerOptions = {
  atBottom: boolean;
  atBottomAnchorRef: MutableRefObject<HTMLElement | null>;
  atBottomRef: MutableRefObject<boolean>;
  atLiveEndRef: MutableRefObject<boolean>;
  getScrollElement: () => HTMLElement | null | undefined;
  /** Whether the latest-end anchor sits at the top: the room's newest row is its first. */
  latestAtTop?: boolean;
  handleOpenEvent: (
    eventId: string,
    highlight?: boolean,
    onScroll?: (accepted: boolean) => void
  ) => void | Promise<void>;
  hideActivity: boolean;
  mx: MatrixClient;
  readUptoEventIdRef?: MutableRefObject<string | undefined>;
  /**
   * Whether reaching the bottom, or coming back to the window there, reads the room's main
   * timeline. Compact never does, also while a room without a thread shows its timeline. Default
   * true.
   */
  readsMainTimeline?: boolean;
  room: Room;
  setAtBottom: Dispatch<SetStateAction<boolean>>;
  /**
   * The room's mounted rows, when they hold its threads' replies (the classic view): reading the
   * room reads the threads of those replies too.
   */
  classicRows?: () => MatrixEvent[];
  threadEventsLength?: number;
  threadId?: string;
  threadInitialRenderMode?: ThreadInitialRenderMode;
  /**
   * The events the open thread renders: reading it at its bottom reaches its newest reply there.
   * The thread model may know newer replies that are not rendered yet.
   */
  threadEvents?: readonly MatrixEvent[];
  threadTailLoaded?: boolean;
  timelineAtLiveEnd: boolean;
  unreadInfo?: { inLiveTimeline: boolean; readUptoEventId: string };
};

const EMPTY_EVENTS: readonly MatrixEvent[] = [];
type ReadContext = ReadReceiptControllerOptions;

// A remote receipt may close the gap even while the reading divider stays detached.
const seenMarkerId = (
  context: ReadContext,
  currentMarker: ReadContext['unreadInfo']
): string | undefined =>
  currentMarker?.inLiveTimeline
    ? currentMarker.readUptoEventId
    : context.readUptoEventIdRef?.current;

/**
 * Whether the reader has seen the newest rows of the room: they have no read marker yet, or the
 * loaded chain that holds the marker runs forward into the live timeline. A marker that is not
 * loaded, or that sits in history cut off from the live end, leaves the rows after it unseen.
 */
const markerReachesLiveTimeline = (room: Room, markerEventId: string | undefined): boolean => {
  if (!markerEventId) return true;
  const markerTimeline = getEventTimeline(room, markerEventId);
  if (!markerTimeline) return false;
  return getFirstLinkedTimeline(markerTimeline, Direction.Forward) === room.getLiveTimeline();
};

/**
 * Whether the reader is still where a read was decided when its frame comes: in the same room
 * and thread, at the bottom of its live end (the latest-end anchor within `reach`, by default the
 * follow threshold), with the window focused. A frame can come late on a busy machine, and what
 * arrived after the reader left, scrolled away or switched windows was not seen.
 */
type StillReading = (roomId: string, threadId: string | undefined, reach?: number) => boolean;

/**
 * If the reader is still at the live edge on the next frame, reads the main timeline (unless
 * already read on focus) and the threads of the mounted Classic replies.
 */
const readRoomOnNextFrame = (
  context: ReadContext,
  markerEventId: string | undefined,
  stillReading: StillReading,
  includeMain = true
): void => {
  const { hideActivity, mx, room } = context;
  if (context.readsMainTimeline === false || !markerReachesLiveTimeline(room, markerEventId))
    return;
  const { roomId } = room;
  requestAnimationFrame(() => {
    if (!stillReading(roomId, undefined)) return;
    if (includeMain) void markMainTimelineAsRead(mx, roomId, hideActivity);
    const rows = context.classicRows?.() ?? [];
    if (rows.length > 0) void markShownThreadRepliesAsRead(mx, roomId, rows, hideActivity);
  });
};

/**
 * Reads the open thread on the next frame once the scroll area rests at the end of its scroll
 * range, or after the last of `THREAD_LANDING_RESTS` rests: its tail is loaded, it is past its
 * loading render, and it has a row. Its rendered replies (`threadEvents`) are the receipt
 * candidates: the tail can count as loaded while only the root is rendered.
 */
const readThreadOnceLanded = (context: ReadContext, stillReading: StillReading): void => {
  const { hideActivity, mx, room, threadId } = context;
  if (!threadId || !context.threadTailLoaded) return;
  if (context.threadInitialRenderMode === 'loading' || !context.threadEventsLength) return;
  const { roomId } = room;
  const threadEvents = context.threadEvents ?? EMPTY_EVENTS;
  const read = () => {
    requestAnimationFrame(() => {
      if (!stillReading(roomId, threadId)) return;
      void markThreadAsRead(mx, roomId, threadId, hideActivity, undefined, threadEvents);
    });
  };
  // The first frame can still measure rows and correct the position after its callbacks run,
  // and a correction can hold the view short of the newest reply long enough for the area to
  // rest. Wait for a rest at the end of the scroll range so the receipt does not overtake that
  // landing; a rest elsewhere (not landed yet, or the reader left) waits for the next one, and
  // the last one reads if `stillReading` still holds.
  const scrollArea = context.getScrollElement();
  if (!scrollArea) {
    read();
    return;
  }
  const readOnceLanded = (rests: number) => {
    void waitForScrollQuiescence(scrollArea).then(() => {
      if (rests > 1 && !stillReading(roomId, threadId, LANDED_PX)) readOnceLanded(rests - 1);
      else read();
    });
  };
  readOnceLanded(THREAD_LANDING_RESTS);
};

/**
 * Tracks whether the reader is at the bottom of the timeline, sends read receipts once they have
 * seen its newest rows (at the bottom of the live end with the window focused, on coming back to
 * the window, and while an open thread loads or grows at its bottom), and gives the timeline its
 * Mark as Read action.
 */
export const useTimelineReadReceiptController = (
  options: ReadReceiptControllerOptions
): { handleMarkAsRead: () => void } => {
  const {
    atBottom,
    atBottomAnchorRef,
    atBottomRef,
    atLiveEndRef,
    getScrollElement,
    latestAtTop = false,
    hideActivity,
    mx,
    room,
    setAtBottom,
    threadEventsLength = 0,
    threadId,
    threadInitialRenderMode = 'live',
    threadTailLoaded = false,
    timelineAtLiveEnd,
  } = options;
  const contextRef = useLatestRef<ReadContext>(options);

  // Out of sight (`useConversationOutOfSightAtom`), the timeline is hidden as a window without the
  // focus is; once it shows again, the reader sees it again.
  const readerSees = useReaderSees();
  const outOfSight = useAtomValue(useConversationOutOfSightAtom());

  // The view is gone once it unmounts; a frame it scheduled then reads nothing.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Measured when the frame comes, not taken from the "at bottom" state (which uses the wider
  // Jump to Latest threshold): read receipts require the anchor at the live follow edge.
  const latestAtTopRef = useLatestRef(latestAtTop);
  const stillReading = useCallback<StillReading>(
    (roomId, threadId, reach = TIMELINE_FOLLOW_BOTTOM_THRESHOLD_PX) => {
      const context = contextRef.current;
      if (!mountedRef.current || context.room.roomId !== roomId || context.threadId !== threadId)
        return false;
      const anchor = atBottomAnchorRef.current;
      if (!anchor || !atLiveEndRef.current || !readerSees()) return false;
      return isLatestAnchorInReach(anchor, getScrollElement(), latestAtTopRef.current, reach);
    },
    [atBottomAnchorRef, atLiveEndRef, contextRef, getScrollElement, latestAtTopRef, readerSees]
  );

  const confirmScrolledAway = useCallback(
    (anchorInReach: boolean) => {
      if (!anchorInReach) setAtBottom(false);
    },
    [setAtBottom]
  );
  const settleScrolledAway = useDebounce(confirmScrolledAway, { wait: SCROLLED_AWAY_DELAY_MS });

  // Jump to Latest uses the wider bottom threshold (96 px) so a small nudge does not flash the
  // button, while read receipts watch the exact live-follow edge (2 px) so unfollowed arrivals
  // inside the 96 px band stay unread until the reader scrolls all the way to the edge.
  const getObserverOptions = useCallback(
    (): IntersectionObserverInit => ({
      root: getScrollElement() ?? null,
      rootMargin: latestAtTop
        ? `${TIMELINE_BOTTOM_THRESHOLD_PX}px 0px 0px`
        : `0px 0px ${TIMELINE_BOTTOM_THRESHOLD_PX}px`,
    }),
    [getScrollElement, latestAtTop]
  );
  const getReadEdgeObserverOptions = useCallback(
    (): IntersectionObserverInit => ({
      root: getScrollElement() ?? null,
      rootMargin: latestAtTop
        ? `${TIMELINE_FOLLOW_BOTTOM_THRESHOLD_PX}px 0px 0px`
        : `0px 0px ${TIMELINE_FOLLOW_BOTTOM_THRESHOLD_PX}px`,
    }),
    [getScrollElement, latestAtTop]
  );
  const getAnchor = useCallback(() => atBottomAnchorRef.current, [atBottomAnchorRef]);

  const handleAnchorReports = (entries: IntersectionObserverEntry[]) => {
    const report = getIntersectionObserverEntry(atBottomAnchorRef.current, entries);
    if (!report) return;
    // Every report restarts the wait, and only the last one decides whether the reader left.
    settleScrolledAway(report.isIntersecting);
    // Away from the live end (a message link's window) the anchor marks only the end of the rows
    // loaded there: Jump to Latest stays offered.
    if (!report.isIntersecting || !atLiveEndRef.current) return;
    setAtBottom(true);
  };
  const handleReadEdgeReports = (entries: IntersectionObserverEntry[]) => {
    const report = getIntersectionObserverEntry(atBottomAnchorRef.current, entries);
    if (!report || !report.isIntersecting || !atLiveEndRef.current || !readerSees()) return;
    const context = contextRef.current;
    if (context.threadId) readThreadOnceLanded(context, stillReading);
    else if (context.readsMainTimeline !== false) {
      const currentMarker = getRoomUnreadInfo(context.room);
      readRoomOnNextFrame(context, seenMarkerId(context, currentMarker), stillReading);
    }
  };
  const observer = useIntersectionObserver(handleAnchorReports, getObserverOptions, getAnchor);
  const readEdgeObserver = useIntersectionObserver(
    handleReadEdgeReports,
    getReadEdgeObserverOptions,
    getAnchor
  );

  // Coming back to the live end, or showing another room there (the view stays mounted), while
  // the anchor stayed within reach changes nothing the observers watch, so they would stay silent:
  // observing the anchor afresh makes both report again.
  const shownRoomId = room.roomId;
  useEffect(() => {
    const anchor = atBottomAnchorRef.current;
    if (!timelineAtLiveEnd || !anchor) return;
    for (const activeObserver of [observer, readEdgeObserver]) {
      if (!activeObserver) continue;
      activeObserver.unobserve(anchor);
      activeObserver.observe(anchor);
    }
  }, [atBottomAnchorRef, observer, readEdgeObserver, shownRoomId, timelineAtLiveEnd]);

  const handleWindowFocus = useCallback(
    (inFocus: boolean) => {
      if (!inFocus || !readerSees()) return;
      const context = contextRef.current;
      if (context.threadId) {
        if (atBottomRef.current && atLiveEndRef.current)
          readThreadOnceLanded(context, stillReading);
        return;
      }
      if (context.readsMainTimeline === false) return;
      const marker = context.unreadInfo;
      const currentMarker = getRoomUnreadInfo(context.room);
      const readUptoEventId = seenMarkerId(context, currentMarker);
      if (!marker?.inLiveTimeline) {
        if (atBottomRef.current) readRoomOnNextFrame(context, readUptoEventId, stillReading);
        return;
      }
      const { room, mx, hideActivity, classicRows } = context;
      if (
        !stillReading(room.roomId, undefined) ||
        !markerReachesLiveTimeline(room, readUptoEventId ?? marker.readUptoEventId)
      )
        return;
      // The divider stays after reading. Only jump if it still marks the unread boundary.
      if (currentMarker?.readUptoEventId !== marker.readUptoEventId) {
        readRoomOnNextFrame(context, readUptoEventId, stillReading);
        return;
      }
      // Read the main timeline at the live edge, before the jump moves the newest rows out of view.
      void markMainTimelineAsRead(mx, room.roomId, hideActivity);
      void context.handleOpenEvent(marker.readUptoEventId, false, (accepted) => {
        if (!classicRows) return;
        const read = () =>
          readRoomOnNextFrame(context, context.readUptoEventIdRef?.current, stillReading, false);
        // An accepted jump may stay put, or start after the first rest.
        const readOnceLanded = (rests: number) => {
          void waitForScrollQuiescence(getScrollElement() ?? null).then(() => {
            if (rowShown(getScrollElement(), marker.readUptoEventId)) read();
            else if (rests > 1) readOnceLanded(rests - 1);
          });
        };
        if (accepted) readOnceLanded(MARKER_JUMP_RESTS);
        else read();
      });
    },
    [atBottomRef, atLiveEndRef, contextRef, getScrollElement, readerSees, stillReading]
  );
  useDocumentFocusChange(handleWindowFocus);
  // Coming back into sight counts as coming back to the window.
  const coveredRef = useRef(outOfSight);
  useEffect(() => {
    const wasCovered = coveredRef.current;
    coveredRef.current = outOfSight;
    if (wasCovered && !outOfSight) handleWindowFocus(isAppWindowFocused());
  }, [handleWindowFocus, outOfSight]);

  // A thread that opens at its newest reply, or gets a reply while the reader sits at its
  // bottom with the window focused, is read.
  useEffect(() => {
    if (!threadId || !atBottom || !timelineAtLiveEnd || !readerSees()) return;
    readThreadOnceLanded(contextRef.current, stillReading);
  }, [
    atBottom,
    contextRef,
    readerSees,
    stillReading,
    threadEventsLength,
    threadId,
    threadInitialRenderMode,
    threadTailLoaded,
    timelineAtLiveEnd,
  ]);

  const { roomId } = room;
  const handleMarkAsRead = useCallback(() => {
    if (threadId) {
      void markThreadAsRead(mx, roomId, threadId, hideActivity);
      return;
    }
    void markRoomAndThreadsAsRead(mx, roomId, hideActivity);
  }, [hideActivity, mx, roomId, threadId]);

  return { handleMarkAsRead };
};
