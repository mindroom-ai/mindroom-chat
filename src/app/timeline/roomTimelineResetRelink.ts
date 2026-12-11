import {
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { RoomEvent, type Room, type RoomEventHandlerMap } from 'matrix-js-sdk';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import {
  getEventIdAbsoluteIndex,
  getLiveTimeline,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { ApplyLoadedEventTimeline } from './roomEventOpenController';

type ScrollToBottomState = {
  count: number;
  smooth: boolean;
};

/** Re-link the room render chain after a limited sync replaces its live timeline. */
export const useRoomTimelineResetRelink = ({
  room,
  threadId,
  eventId,
  timeline,
  rebuildTimeline,
  setTimeline,
  isViewportAtBottomNow,
  scrollToBottomRef,
}: {
  room: Room;
  threadId?: string;
  eventId: string | undefined;
  timeline: Timeline;
  rebuildTimeline: () => Timeline;
  setTimeline: Dispatch<SetStateAction<Timeline>>;
  isViewportAtBottomNow: () => boolean;
  scrollToBottomRef: MutableRefObject<ScrollToBottomState>;
}): void => {
  const viewRef = useRef({ threadId, eventId, timeline });
  viewRef.current = { threadId, eventId, timeline };

  useEffect(() => {
    const relinkIfOrphaned = () => {
      const view = viewRef.current;
      if (view.threadId || view.eventId || !view.timeline.linkedTimelines.length) return;
      if (view.timeline.linkedTimelines.includes(getLiveTimeline(room))) return;

      const rebuiltTimeline = rebuildTimeline();
      // Close the duplicate-reset window before React commits the state update.
      viewRef.current = { ...view, timeline: rebuiltTimeline };
      if (isViewportAtBottomNow()) {
        scrollToBottomRef.current.count += 1;
        scrollToBottomRef.current.smooth = false;
      }
      setTimeline(rebuiltTimeline);
    };

    const handleTimelineReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (
      eventRoom,
      timelineSet
    ) => {
      if (eventRoom?.roomId !== room.roomId) return;
      if (timelineSet !== room.getUnfilteredTimelineSet()) return;
      relinkIfOrphaned();
    };

    room.on(RoomEvent.TimelineReset, handleTimelineReset);
    // Recover a reset between render and passive-effect subscription.
    relinkIfOrphaned();
    return () => {
      room.removeListener(RoomEvent.TimelineReset, handleTimelineReset);
    };
  }, [room, rebuildTimeline, setTimeline, isViewportAtBottomNow, scrollToBottomRef]);
};

/** Follow a detached event into the live timeline once sync delivers its authoritative copy. */
export const useDetachedRoomTimelineRelink = (opts: {
  room: Room;
  threadId?: string;
  eventId?: string;
  timeline: Timeline;
  focusItemRef: RefObject<{ eventId?: string } | undefined>;
  applyLoadedEventTimeline: ApplyLoadedEventTimeline;
  rebuildTimeline: () => Timeline;
  setRelinkedTimeline: (timeline: Timeline) => void;
}): void => {
  const {
    room,
    threadId,
    timeline: { linkedTimelines },
  } = opts;
  const optsRef = useLatestRef(opts);
  useEffect(() => {
    const timelineSet = room.getUnfilteredTimelineSet();
    if (
      threadId ||
      !linkedTimelines.length ||
      linkedTimelines.includes(timelineSet.getLiveTimeline())
    )
      return;

    let scheduled = false;
    let done = false;
    const schedule = () => {
      if (scheduled || done) return;
      scheduled = true;
      // The live timeline must contain the whole synchronous sync batch before rebinding.
      queueMicrotask(() => {
        scheduled = false;
        const view = optsRef.current;
        if (
          done ||
          view.room !== room ||
          view.threadId ||
          view.timeline.linkedTimelines !== linkedTimelines
        )
          return;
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
        }
      });
    };
    const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      _event,
      _room,
      _start,
      _removed,
      data
    ) => {
      if (data?.liveEvent && data.timeline === timelineSet.getLiveTimeline()) schedule();
    };
    const onTimelineReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (
      eventRoom,
      resetTimelineSet
    ) => {
      if (eventRoom?.roomId === room.roomId && resetTimelineSet === timelineSet) schedule();
    };
    room.on(RoomEvent.Timeline, onTimeline);
    room.on(RoomEvent.TimelineReset, onTimelineReset);
    schedule();
    return () => {
      done = true;
      room.removeListener(RoomEvent.Timeline, onTimeline);
      room.removeListener(RoomEvent.TimelineReset, onTimelineReset);
    };
  }, [linkedTimelines, optsRef, room, threadId]);
};
