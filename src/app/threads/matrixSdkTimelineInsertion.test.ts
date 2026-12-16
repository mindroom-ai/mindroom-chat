import {
  createClient,
  Direction,
  EventTimelineSet,
  EventType,
  MatrixEvent,
  Room,
  RoomState,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOM_ID = '!room:example.org';
const ROOT_ID = '$root';
const USER_ID = '@alice:example.org';

const makeClient = () => createClient({ baseUrl: 'https://example.org', userId: USER_ID });

const makeEvent = (id: string, timestamp: number, isReply = false): MatrixEvent =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM_ID,
    sender: USER_ID,
    type: 'm.room.message',
    origin_server_ts: timestamp,
    content: {
      msgtype: 'm.text',
      body: id,
      ...(isReply
        ? {
            'm.relates_to': {
              rel_type: 'm.thread',
              event_id: ROOT_ID,
            },
          }
        : {}),
    },
  });

const makeTimelineSet = () => {
  const timelineSet = new EventTimelineSet(undefined, { timelineSupport: true }, makeClient());
  return {
    roomState: new RoomState(ROOM_ID),
    timelineSet,
    liveTimeline: timelineSet.getLiveTimeline(),
  };
};

const expectDenseTimestamps = (events: MatrixEvent[], timestamps: number[]) => {
  expect(events).toHaveLength(timestamps.length);
  expect(events.every((_event, index) => index in events)).toBe(true);
  expect(events.map((event) => event.getTs())).toEqual(timestamps);
};

describe('matrix-js-sdk timeline insertion', () => {
  it('orders a reply from the beginning when its parent is absent', () => {
    const { roomState, timelineSet, liveTimeline } = makeTimelineSet();
    const newest = makeEvent('$newest', 3, true);
    const missing = makeEvent('$missing', 2, true);
    timelineSet.addEventToTimeline(newest, liveTimeline, {
      toStartOfTimeline: false,
      addToState: false,
    });

    timelineSet.insertEventIntoTimeline(missing, liveTimeline, roomState, false);

    expectDenseTimestamps(liveTimeline.getEvents(), [2, 3]);
    expect(timelineSet.findEventById('$missing')).toBe(missing);
    expect(timelineSet.eventIdToTimeline('$missing')).toBe(liveTimeline);
    expect(timelineSet.findEventById(ROOT_ID)).toBeUndefined();
  });

  it('orders a reply after its parent in the target timeline', () => {
    const { roomState, timelineSet, liveTimeline } = makeTimelineSet();
    const root = makeEvent(ROOT_ID, 1);
    const newest = makeEvent('$newest', 3, true);
    const missing = makeEvent('$missing', 2, true);
    timelineSet.addEventToTimeline(root, liveTimeline, {
      toStartOfTimeline: false,
      addToState: false,
    });
    timelineSet.addEventToTimeline(newest, liveTimeline, {
      toStartOfTimeline: false,
      addToState: false,
    });

    timelineSet.insertEventIntoTimeline(missing, liveTimeline, roomState, false);

    expectDenseTimestamps(liveTimeline.getEvents(), [1, 2, 3]);
    expect(timelineSet.findEventById('$missing')).toBe(missing);
    expect(timelineSet.eventIdToTimeline('$missing')).toBe(liveTimeline);
    expect(timelineSet.findEventById(ROOT_ID)).toBe(root);
    expect(timelineSet.eventIdToTimeline(ROOT_ID)).toBe(liveTimeline);
  });

  it('orders a reply when its parent is in a separate timeline', () => {
    const { roomState, timelineSet, liveTimeline } = makeTimelineSet();
    const olderTimeline = timelineSet.addTimeline();
    const root = makeEvent(ROOT_ID, 1);
    const newest = makeEvent('$newest', 3, true);
    const missing = makeEvent('$missing', 2, true);
    timelineSet.addEventToTimeline(root, olderTimeline, {
      toStartOfTimeline: false,
      addToState: false,
    });
    timelineSet.addEventToTimeline(newest, liveTimeline, {
      toStartOfTimeline: false,
      addToState: false,
    });

    timelineSet.insertEventIntoTimeline(missing, liveTimeline, roomState, false);

    expectDenseTimestamps(liveTimeline.getEvents(), [2, 3]);
    expectDenseTimestamps(olderTimeline.getEvents(), [1]);
    expect(timelineSet.findEventById('$missing')).toBe(missing);
    expect(timelineSet.eventIdToTimeline('$missing')).toBe(liveTimeline);
    expect(timelineSet.findEventById(ROOT_ID)).toBe(root);
    expect(timelineSet.eventIdToTimeline(ROOT_ID)).toBe(olderTimeline);
  });

  it('orders a reply when its parent is in a linked neighboring timeline', () => {
    const { roomState, timelineSet, liveTimeline } = makeTimelineSet();
    const olderTimeline = timelineSet.addTimeline();
    olderTimeline.setNeighbouringTimeline(liveTimeline, Direction.Forward);
    liveTimeline.setNeighbouringTimeline(olderTimeline, Direction.Backward);
    const root = makeEvent(ROOT_ID, 1);
    const newest = makeEvent('$newest', 3, true);
    const missing = makeEvent('$missing', 2, true);
    timelineSet.addEventToTimeline(root, olderTimeline, {
      toStartOfTimeline: false,
      addToState: false,
    });
    timelineSet.addEventToTimeline(newest, liveTimeline, {
      toStartOfTimeline: false,
      addToState: false,
    });

    timelineSet.insertEventIntoTimeline(missing, liveTimeline, roomState, false);

    expectDenseTimestamps(liveTimeline.getEvents(), [2, 3]);
    expectDenseTimestamps(olderTimeline.getEvents(), [1]);
    expect(olderTimeline.getNeighbouringTimeline(Direction.Forward)).toBe(liveTimeline);
    expect(liveTimeline.getNeighbouringTimeline(Direction.Backward)).toBe(olderTimeline);
    expect(timelineSet.findEventById('$missing')).toBe(missing);
    expect(timelineSet.eventIdToTimeline('$missing')).toBe(liveTimeline);
    expect(timelineSet.findEventById(ROOT_ID)).toBe(root);
    expect(timelineSet.eventIdToTimeline(ROOT_ID)).toBe(olderTimeline);
  });
});

const member = () =>
  new MatrixEvent({
    ...makeEvent('$member', 0).event,
    type: EventType.RoomMember,
    state_key: USER_ID,
    content: { membership: 'join' },
  });

const makeRoomThread = () => {
  const client = makeClient();
  vi.spyOn(client, 'supportsThreads').mockReturnValue(true);
  const room = new Room(ROOM_ID, client, USER_ID, { timelineSupport: true });
  const thread = room.createThread(ROOT_ID, undefined, [], false, true);
  return { room, thread, timeline: thread.liveTimeline };
};

const noTimelineState = { startState: undefined, endState: undefined };

// Calling getState would materialize it, so check the stored state directly.
describe('matrix-js-sdk lazy thread timeline state', () => {
  let previousSupport: FeatureSupport;
  beforeEach(() => {
    previousSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.None;
  });
  afterEach(() => {
    Thread.hasServerSideSupport = previousSupport;
    vi.restoreAllMocks();
  });

  it('keeps both pagination tokens loose and transfers only the requested end', () => {
    const { timeline } = makeRoomThread();
    expect(timeline).toMatchObject(noTimelineState);
    timeline.setPaginationToken('older', Direction.Backward, true);
    timeline.setPaginationToken('newer', Direction.Forward);
    expect(timeline.getPaginationToken(Direction.Backward)).toBe('older');
    expect(timeline.getPaginationToken(Direction.Forward)).toBe('newer');
    const invalid = 'sideways' as Direction;
    expect(() => timeline.getPaginationToken(invalid)).toThrow('Invalid direction');
    expect(() => timeline.setPaginationToken('bad', invalid)).toThrow('Invalid direction');
    expect(timeline).toMatchObject(noTimelineState);

    const state = timeline.getState(Direction.Backward)!;
    expect(state.paginationToken).toBe('older');
    expect(timeline.getBackwardPaginationTokenForCache()).toBeUndefined();
    timeline.setPaginationToken(null, Direction.Backward);
    expect(state.paginationToken).toBeNull();
    expect(timeline.getPaginationToken(Direction.Backward)).toBeNull();
    expect(timeline.hasUnanchoredBackwardPaginationToken()).toBe(true);
    state.paginationToken = 'state cursor';
    expect(timeline.getPaginationToken(Direction.Backward)).toBe('state cursor');
    expect(timeline.getPaginationToken(Direction.Forward)).toBe('newer');
    expect(timeline).toMatchObject({ endState: undefined });
  });

  it('uses room state for live and historical replies without storing thread state', () => {
    const { room, thread, timeline } = makeRoomThread();
    room.currentState.setStateEvents([member()]);
    const live = makeEvent('$live', 2, true);
    const historical = makeEvent('$historical', 1, true);
    thread.addEvents([live], false);
    thread.addEvents([historical], true);

    expectDenseTimestamps(thread.events, [1, 2]);
    const sender = room.currentState.getSentinelMember(USER_ID);
    expect(live.sender).toBe(sender);
    expect(historical.sender).toBe(sender);
    expect(timeline).toMatchObject(noTimelineState);
  });

  it('materializes owned state for direct insertion and initialization', () => {
    const { room, thread, timeline } = makeRoomThread();
    const direct = makeEvent('$direct', 1, true);
    timeline.addEvent(direct, { toStartOfTimeline: true, addToState: false });
    expect(timeline).toMatchObject({ startState: expect.any(RoomState), endState: undefined });
    expect(direct.sender).toBe(timeline.getState(Direction.Backward)!.getSentinelMember(USER_ID));

    const context = thread.timelineSet.addTimeline();
    context.setPaginationToken('newer', Direction.Forward);
    const membership = member();
    context.initialiseState([membership]);
    const start = context.getState(Direction.Backward)!;
    const end = context.getState(Direction.Forward)!;
    expect(start).not.toBe(end);
    expect(end).not.toBe(room.currentState);
    expect(end.paginationToken).toBe('newer');
    for (const state of [start, end]) {
      expect(state.getStateEvents(EventType.RoomMember, USER_ID)).toBe(membership);
    }
  });

  it('materializes state on reset, preserving live-end identity and cloning state', () => {
    const { thread, timeline } = makeRoomThread();
    const state = timeline.getState(Direction.Forward)!;
    timeline.setPaginationToken('carry', Direction.Forward);
    const membership = member();
    state.setStateEvents([membership]);
    thread.timelineSet.resetLiveTimeline('back', 'forward');
    const next = thread.liveTimeline;
    expect(next.getState(Direction.Forward)).toBe(state);
    expect(timeline.getPaginationToken(Direction.Forward)).toBe('forward');
    expect(next.getPaginationToken(Direction.Forward)).toBe('carry');
    expect(next.getPaginationToken(Direction.Backward)).toBe('back');
    const copy = timeline.getState(Direction.Forward)!;
    expect(copy).not.toBe(state);
    expect(copy.getStateEvents(EventType.RoomMember, USER_ID)).toBe(membership);
    const start = next.getState(Direction.Backward)!;
    expect(start).not.toBe(state);
    expect(start.getStateEvents(EventType.RoomMember, USER_ID)).toBe(membership);
  });

  it('keeps ordinary room timelines eager and roomless timelines stateless', () => {
    const { room } = makeRoomThread();
    expect(room.getLiveTimeline()).toMatchObject({
      startState: expect.any(RoomState),
      endState: expect.any(RoomState),
    });
    const { liveTimeline } = makeTimelineSet();
    liveTimeline.setPaginationToken('notifications', Direction.Backward);
    expect(liveTimeline.getPaginationToken(Direction.Backward)).toBe('notifications');
    expect(liveTimeline.getState(Direction.Backward)).toBeUndefined();
    expect(liveTimeline).toMatchObject(noTimelineState);
  });
});
