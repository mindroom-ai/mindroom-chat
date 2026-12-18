import { Direction, type EventTimelineSet, type MatrixClient } from 'matrix-js-sdk';
import { registerMemoryGauges } from '../../diagnostics/memorySampler';

/** Counts SDK timeline slots, not unique events. Never creates timelines or walks event contents. */
export const registerMatrixMemoryGauges = (mx: MatrixClient): (() => void) =>
  registerMemoryGauges('matrix', () => {
    const rooms = mx.getRooms();
    let roomLiveEvents = 0;
    let threads = 0;
    let threadEvents = 0;
    let nonLiveTimelines = 0;
    let nonLiveEvents = 0;
    let pendingPagination = 0;
    const countRetained = (set: EventTimelineSet) => {
      const live = set.getLiveTimeline();
      for (const timeline of set.getTimelines()) {
        if (timeline !== live) {
          nonLiveTimelines += 1;
          nonLiveEvents += timeline.getEvents().length;
        }
        pendingPagination += Number(!!timeline.paginationRequests[Direction.Backward]);
        pendingPagination += Number(!!timeline.paginationRequests[Direction.Forward]);
      }
    };
    for (const room of rooms) {
      roomLiveEvents += room.getLiveTimeline().getEvents().length;
      const timelineSets = room.getTimelineSets();
      timelineSets.forEach(countRetained);
      for (const set of room.threadsTimelineSets) {
        if (!timelineSets.includes(set)) countRetained(set);
      }
      const roomThreads = room.getThreads();
      threads += roomThreads.length;
      for (const thread of roomThreads) {
        threadEvents += thread.liveTimeline.getEvents().length;
        countRetained(thread.timelineSet);
      }
    }
    return {
      rooms: rooms.length,
      room_live_events: roomLiveEvents,
      threads,
      thread_events: threadEvents,
      sdk_non_live_timelines: nonLiveTimelines,
      sdk_non_live_events: nonLiveEvents,
      sdk_pending_pagination: pendingPagination,
    };
  });
