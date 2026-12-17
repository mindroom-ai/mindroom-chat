import type { MatrixClient } from 'matrix-js-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerMatrixMemoryGauges } from './memoryGauges';

type Group = () => Readonly<Record<string, number | undefined>>;
const groups = vi.hoisted(() => new Map<string, Group>());

vi.mock('../../diagnostics/memorySampler', () => ({
  registerMemoryGauges: (name: string, read: Group) => {
    groups.set(name, read);
    return () => groups.delete(name);
  },
}));

const timeline = (count: number, pending = false) => ({
  getEvents: () => ({ length: count }),
  paginationRequests: { b: pending ? Promise.resolve(true) : null, f: null },
});

const timelineSet = (live: number, retained?: number) => {
  const current = timeline(live);
  return {
    getLiveTimeline: () => current,
    getTimelines: () => (retained === undefined ? [current] : [timeline(retained, true), current]),
  };
};

const room = (liveEvents: number, threadEvents: number[]) => {
  const unfiltered = timelineSet(liveEvents, 2);
  const filtered = timelineSet(50, 3);
  const threads = threadEvents.map((count) => {
    const set = timelineSet(count, 1);
    return { timelineSet: set, liveTimeline: set.getLiveTimeline() };
  });
  return {
    getLiveTimeline: vi.fn(unfiltered.getLiveTimeline),
    getTimelineSets: () => [unfiltered, filtered],
    threadsTimelineSets: [],
    getThreads: vi.fn(() => threads),
  };
};

describe('matrix memory gauges', () => {
  beforeEach(() => groups.clear());

  it('counts live and retained room and thread timelines, pending pagination, and unregisters', () => {
    const rooms = [room(10, [3, 4]), room(5, []), room(1, [7])];
    const getRooms = vi.fn(() => rooms);
    const mx = { getRooms } as unknown as MatrixClient;

    const unregister = registerMatrixMemoryGauges(mx);

    expect(groups.get('matrix')?.()).toEqual({
      rooms: 3,
      room_live_events: 16,
      threads: 3,
      thread_events: 14,
      sdk_non_live_timelines: 9,
      sdk_non_live_events: 18,
      sdk_pending_pagination: 9,
    });
    expect(getRooms).toHaveBeenCalledOnce();
    rooms.forEach((entry) => {
      expect(entry.getThreads).toHaveBeenCalledOnce();
      expect(entry.getLiveTimeline).toHaveBeenCalledOnce();
    });
    unregister();
    expect(groups.size).toBe(0);
  });

  it.each([
    { overlap: false, timelines: 5, events: 24, pending: 7 },
    { overlap: true, timelines: 4, events: 13, pending: 6 },
  ])('counts thread-list timelines and live pagination once (overlap: $overlap)', (expected) => {
    const entry = room(10, [3]);
    const live = {
      getEvents: () => ({ length: 100 }),
      paginationRequests: { b: Promise.resolve(true), f: Promise.resolve(true) },
    };
    const all = {
      getLiveTimeline: () => live,
      getTimelines: () => [timeline(7, true), live],
    };
    const mine = expected.overlap ? entry.getTimelineSets()[1]! : timelineSet(50, 11);
    const mx = {
      getRooms: () => [{ ...entry, threadsTimelineSets: [all, mine] }],
    } as unknown as MatrixClient;

    registerMatrixMemoryGauges(mx);

    expect(groups.get('matrix')?.()).toMatchObject({
      room_live_events: 10,
      thread_events: 3,
      sdk_non_live_timelines: expected.timelines,
      sdk_non_live_events: expected.events,
      sdk_pending_pagination: expected.pending,
    });
  });
});
