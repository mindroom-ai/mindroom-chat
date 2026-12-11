import { useEffect, type MutableRefObject, type RefObject } from 'react';
import {
  Direction,
  RoomEvent,
  type EventTimeline,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import { getEventIdAbsoluteIndex, type Timeline } from '../event-store/timeline/timelinePagination';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { ApplyLoadedEventTimeline } from './roomEventOpenController';
import type { ScrollToBottomState } from './roomFocusScrollController';

/** Keep a room view attached to live, or rebind its focused row when detached context joins live. */
export const useRoomTimelineResetRelink = (opts: {
  room: Room;
  threadId?: string;
  eventId?: string;
  timeline: Timeline;
  liveTimelineLinked: boolean;
  focusItemRef: RefObject<{ eventId?: string } | undefined>;
  applyLoadedEventTimeline: ApplyLoadedEventTimeline;
  rebuildTimeline: () => Timeline;
  setRelinkedTimeline: (timeline: Timeline) => void;
  isViewportAtBottomNow: () => boolean;
  scrollToBottomRef: MutableRefObject<ScrollToBottomState>;
  paginateLiveBack: (live: EventTimeline) => Promise<boolean>;
}): void => {
  const {
    room,
    threadId,
    timeline: { linkedTimelines },
  } = opts;
  const optsRef = useLatestRef(opts);
  useEffect(() => {
    if (threadId || !linkedTimelines.length) return;
    const timelineSet = room.getUnfilteredTimelineSet();
    // Keep the role of this displayed chain even when TimelineReset replaces the SDK live edge.
    const followsLive = optsRef.current.liveTimelineLinked;
    const isCurrent = (view: typeof opts) =>
      view.room === room && !view.threadId && view.timeline.linkedTimelines === linkedTimelines;

    let rebuiltChain = linkedTimelines;
    const relinkLive = () => {
      const view = optsRef.current;
      if (!isCurrent(view) || view.eventId || rebuiltChain.includes(timelineSet.getLiveTimeline()))
        return;
      const rebuilt = view.rebuildTimeline();
      // Close the duplicate-reset window before React commits the state update.
      rebuiltChain = rebuilt.linkedTimelines;
      if (view.isViewportAtBottomNow()) {
        view.scrollToBottomRef.current.count += 1;
        view.scrollToBottomRef.current.smooth = false;
      }
      view.setRelinkedTimeline(rebuilt);
    };

    let scheduled = false;
    let done = false;
    let liveBackPaging = false;
    const attemptedLiveTokens = new WeakMap<EventTimeline, Set<string>>();
    const exhaustedLive = new WeakSet<EventTimeline>();
    const scheduleDetachedRelink = () => {
      if (scheduled || done) return;
      scheduled = true;
      // The live timeline must contain the whole synchronous sync batch before rebinding.
      queueMicrotask(() => {
        scheduled = false;
        const view = optsRef.current;
        if (done || !isCurrent(view)) return;
        const live = timelineSet.getLiveTimeline();
        if (linkedTimelines.includes(live)) return;

        const liveChain = getLinkedTimelines(live);
        for (const anchorId of [view.focusItemRef.current?.eventId, view.eventId]) {
          if (!anchorId) continue;
          const anchorTimeline = timelineSet.getTimelineForEvent(anchorId);
          if (!anchorTimeline) continue;
          const index = getEventIdAbsoluteIndex(liveChain, anchorTimeline, anchorId);
          if (index === undefined) continue;
          done = true;
          view.applyLoadedEventTimeline(anchorId, liveChain, index, {
            highlight: false,
            scrollTo: true,
          });
          return;
        }
        const timelines = timelineSet.getTimelines();
        if (linkedTimelines.some((t) => !t.getEvents().length || !timelines.includes(t))) {
          done = true;
          view.setRelinkedTimeline(view.rebuildTimeline());
          return;
        }

        // Sync cut this detached chain's forward edge. Try joining it from live instead.
        const edge = linkedTimelines.at(-1);
        const liveEdge = liveChain[0] ?? live;
        const liveBackToken = liveEdge.getPaginationToken(Direction.Backward);
        if (
          edge?.getPaginationToken(Direction.Forward) === null &&
          !edge.getNeighbouringTimeline(Direction.Forward) &&
          liveBackToken !== null &&
          !liveBackPaging &&
          !exhaustedLive.has(liveEdge)
        ) {
          const attempted = attemptedLiveTokens.get(liveEdge) ?? new Set<string>();
          if (attempted.has(liveBackToken)) return;
          attempted.add(liveBackToken);
          attemptedLiveTokens.set(liveEdge, attempted);
          liveBackPaging = true;
          void view.paginateLiveBack(liveEdge).then(
            (more) => {
              liveBackPaging = false;
              if (!more) exhaustedLive.add(liveEdge);
              scheduleDetachedRelink();
            },
            () => {
              liveBackPaging = false;
            }
          );
        }
      });
    };
    const relink = followsLive ? relinkLive : scheduleDetachedRelink;
    const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      _event,
      _room,
      _start,
      _removed,
      data
    ) => {
      if (data?.liveEvent && data.timeline === timelineSet.getLiveTimeline())
        scheduleDetachedRelink();
    };
    const onTimelineReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (
      eventRoom,
      resetTimelineSet
    ) => {
      if (eventRoom?.roomId === room.roomId && resetTimelineSet === timelineSet) relink();
    };
    if (!followsLive) room.on(RoomEvent.Timeline, onTimeline);
    room.on(RoomEvent.TimelineReset, onTimelineReset);
    // Recover a reset or promotion between render and passive-effect subscription.
    relink();
    return () => {
      done = true;
      if (!followsLive) room.removeListener(RoomEvent.Timeline, onTimeline);
      room.removeListener(RoomEvent.TimelineReset, onTimelineReset);
    };
  }, [linkedTimelines, optsRef, room, threadId]);
};
