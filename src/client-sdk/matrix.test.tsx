// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import {
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  RoomMemberEvent,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { useSyncExternalStore } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getAgentTrustVersion,
  publishKnownMindroomAgents,
  registerTrustClient,
} from '../app/matrix/protocol/agentTrustStore';
import {
  AuthenticatedImage,
  getLoadedThreadSilentRuns,
  getMemberDisplayName,
  getRoomPermissions,
  hasActiveRoomMindroomAgent,
  isMindroomAgentUserId,
  isRoomMindroomAgent,
  mxcUrlToHttp,
  subscribeLoadedThreadSilentRuns,
  useAgentTrustVersion,
  useHasActiveRoomMindroomAgent,
  useRoomMindroomAgent,
  useRoomPermissions,
  type LoadedThreadSilentRuns,
} from './matrix';

const CREATOR = '@creator:example.org';
const MODERATOR = '@moderator:example.org';
const MEMBER = '@ada:example.org';

afterEach(cleanup);

const stateEvent = (type: string, content: Record<string, unknown>) =>
  new MatrixEvent({
    type,
    room_id: '!lobby:example.org',
    sender: CREATOR,
    state_key: '',
    content,
  });

/** A room with these power levels, as its member sees it, possibly before its create event. */
const roomWith = (roomVersion: string | undefined, powerLevels: Record<string, unknown>) => {
  const client = createClient({ baseUrl: 'https://example.org', userId: MEMBER });
  const room = new Room('!lobby:example.org', client, MEMBER);
  room.currentState.setStateEvents([
    ...(roomVersion ? [stateEvent('m.room.create', { room_version: roomVersion })] : []),
    stateEvent('m.room.power_levels', powerLevels),
  ]);
  return room;
};

const levels = {
  users: { [MODERATOR]: 50 },
  users_default: 0,
  events: { 'm.room.message': 10, 'm.room.power_levels': 100 },
  state_default: 50,
};

const silentRun = (room: Room, root: string) =>
  new MatrixEvent({
    room_id: room.roomId,
    event_id: '$audit',
    sender: MEMBER,
    type: 'io.mindroom.scheduled.run',
    content: {
      'io.mindroom.scheduled_run': {
        version: 1,
        thread_id: root,
        task_id: 'sample',
        agent_name: 'sample',
        trigger_event_id: '$trigger',
        outcome: 'no_report',
        started_at_ms: 10,
        ended_at_ms: 20,
      },
    },
  });

it('exposes SDK v86 passive silent-run reads and subscriptions', async () => {
  const room = roomWith('11', levels);
  const root = '$sample';
  const before: LoadedThreadSilentRuns = getLoadedThreadSilentRuns(room, root);
  expect(before).toEqual({ events: [], complete: false });
  const listener = vi.fn();
  const stop = subscribeLoadedThreadSilentRuns(room, root, listener);
  const event = silentRun(room, root);
  await room.addLiveEvents([event], { addToState: false });
  expect(listener).toHaveBeenCalledOnce();
  expect(getLoadedThreadSilentRuns(room, root)).toEqual({ events: [event], complete: false });
  stop();
});

it('keeps an unchanged silent-run snapshot when useSyncExternalStore resubscribes', async () => {
  const room = roomWith('11', levels);
  const root = '$sample';
  const event = silentRun(room, root);
  await room.addLiveEvents([event], { addToState: false });
  const listenerCounts = () => [
    room.listenerCount(RoomEvent.Timeline),
    room.client.listenerCount(MatrixEventEvent.Decrypted),
    event.listenerCount(MatrixEventEvent.BeforeRedaction),
  ];
  const baseline = listenerCounts();
  let renderCount = 0;
  const { result, rerender, unmount } = renderHook(() => {
    const snapshot = useSyncExternalStore(
      (listener) => subscribeLoadedThreadSilentRuns(room, root, listener),
      () => getLoadedThreadSilentRuns(room, root)
    );
    // Bound the failure if an unstable snapshot causes a passive-effect render loop.
    if (++renderCount > 2) throw new Error('Unchanged silent runs caused an extra render');
    return snapshot;
  });
  const initial = result.current;
  expect(initial).toEqual({ events: [event], complete: false });

  rerender();
  await Promise.resolve();

  expect(result.current).toBe(initial);
  expect(getLoadedThreadSilentRuns(room, root)).toBe(initial);
  expect(listenerCounts()).toEqual(baseline.map((count) => count + 1));
  unmount();
  expect(listenerCounts()).toEqual(baseline);
});

describe('useRoomPermissions', () => {
  it("answers for a user below and above the room's event and state levels", () => {
    const { result } = renderHook(() => useRoomPermissions(roomWith('11', levels)));
    expect(result.current.event('m.room.message', MEMBER)).toBe(false);
    expect(result.current.stateEvent('m.room.topic', MEMBER)).toBe(false);
    expect(result.current.event('m.room.message', MODERATOR)).toBe(true);
    expect(result.current.stateEvent('m.room.topic', MODERATOR)).toBe(true);
    // Before room version 12 the creator has only the level the power levels give.
    expect(result.current.stateEvent('m.room.topic', CREATOR)).toBe(false);
  });

  it("lets a version 12 room's creator do everything, whatever the power levels say", () => {
    const { result } = renderHook(() => useRoomPermissions(roomWith('12', levels)));
    expect(result.current.stateEvent('m.room.power_levels', CREATOR)).toBe(true);
    expect(result.current.action('ban', CREATOR)).toBe(true);
    expect(result.current.stateEvent('m.room.power_levels', MEMBER)).toBe(false);
  });

  it('answers again when the room changes its power levels', () => {
    const room = roomWith('11', { users_default: 0, events_default: 0 });
    const { result } = renderHook(() => useRoomPermissions(room));
    expect(result.current.event('m.room.message', MEMBER)).toBe(true);

    const raised = stateEvent('m.room.power_levels', {
      events_default: 0,
      events: { 'm.room.message': 50 },
    });
    act(() => {
      room.currentState.setStateEvents([raised]);
      room.client.emit(RoomStateEvent.Events, raised, room.currentState, null);
    });
    expect(result.current.event('m.room.message', MEMBER)).toBe(false);
  });
});

describe('getRoomPermissions', () => {
  /** Each answer `permissions` gives, for a user below the levels, a moderator and the creator. */
  const answers = (permissions: ReturnType<typeof getRoomPermissions>) =>
    [MEMBER, MODERATOR, CREATOR].map((userId) => [
      permissions.event('m.room.message', userId),
      permissions.stateEvent('m.room.topic', userId),
      permissions.stateEvent('m.room.power_levels', userId),
      permissions.action('ban', userId),
      permissions.notification('room', userId),
    ]);

  it("gives, read once, the hook's answers for a user below the levels, a moderator and a version 12 room's creator", () => {
    const room = roomWith('12', levels);
    const { result } = renderHook(() => useRoomPermissions(room));
    const read = answers(getRoomPermissions(room));
    expect(read).toEqual([
      [false, false, false, false, false],
      [true, true, false, true, true],
      [true, true, true, true, true],
    ]);
    expect(read).toEqual(answers(result.current));
  });

  it('has a change of power levels in the next read', () => {
    const room = roomWith('11', { users_default: 0, events_default: 0 });
    const before = getRoomPermissions(room);
    expect(before.event('m.room.message', MEMBER)).toBe(true);
    room.currentState.setStateEvents([
      stateEvent('m.room.power_levels', { events_default: 0, events: { 'm.room.message': 50 } }),
    ]);
    expect(getRoomPermissions(room).event('m.room.message', MEMBER)).toBe(false);
    expect(before.event('m.room.message', MEMBER)).toBe(true);
  });

  it('uses power levels before the create event and sees version 12 creator power on the next read', () => {
    const room = roomWith(undefined, levels);
    const before = getRoomPermissions(room);
    expect(before.stateEvent('m.room.topic', MODERATOR)).toBe(true);
    expect(before.stateEvent('m.room.topic', CREATOR)).toBe(false);

    room.currentState.setStateEvents([stateEvent('m.room.create', { room_version: '12' })]);
    const after = getRoomPermissions(room);
    expect(after.stateEvent('m.room.topic', CREATOR)).toBe(true);
    expect(after.stateEvent('m.room.topic', MEMBER)).toBe(false);
    expect(before.stateEvent('m.room.topic', CREATOR)).toBe(false);
  });
});

describe('getMemberDisplayName', () => {
  const memberEvent = (
    userId: string,
    membership: string,
    displayname?: string,
    previousName?: string
  ) =>
    new MatrixEvent({
      type: 'm.room.member',
      room_id: '!lobby:example.org',
      sender: userId,
      state_key: userId,
      content: { membership, displayname },
      unsigned: previousName
        ? { prev_content: { membership: 'join', displayname: previousName } }
        : undefined,
    });

  it('names a member as the app does: a unique name, a shared one with the user ID, and the last name of one who left', () => {
    const client = createClient({ baseUrl: 'https://example.org', userId: MEMBER });
    const room = new Room('!lobby:example.org', client, MEMBER);
    room.currentState.setStateEvents([
      memberEvent(MEMBER, 'join', 'Ada'),
      memberEvent('@sam:example.org', 'join', 'Sam'),
      memberEvent('@samuel:example.org', 'join', 'Sam'),
      memberEvent('@grace:example.org', 'leave', undefined, 'Grace'),
    ]);
    expect(getMemberDisplayName(room, MEMBER)).toBe('Ada');
    expect(getMemberDisplayName(room, '@sam:example.org')).toBe(
      'Sam (\u2066@sam:example.org\u2069)'
    );
    expect(getMemberDisplayName(room, '@samuel:example.org')).toBe(
      'Sam (\u2066@samuel:example.org\u2069)'
    );
    expect(getMemberDisplayName(room, '@grace:example.org')).toBe('Grace');
    expect(getMemberDisplayName(room, '@stranger:example.org')).toBeUndefined();
  });
});

describe('isMindroomAgentUserId', () => {
  it("tells an agent's user ID from a person's", () => {
    expect(isMindroomAgentUserId('@mindroom_helper:example.org')).toBe(true);
    expect(isMindroomAgentUserId(MEMBER)).toBe(false);
  });
});

it('exports AuthenticatedImage and forwards its image attributes', () => {
  const src = 'https://example.org/avatar.png';
  render(<AuthenticatedImage src={src} alt="Avatar" width={16} height={16} />);
  const image = screen.getByRole('img', { name: 'Avatar' });
  expect(image.getAttribute('src')).toBe(src);
  expect(image.getAttribute('width')).toBe('16');
  expect(image.getAttribute('height')).toBe('16');
});

describe('mxcUrlToHttp', () => {
  const client = createClient({ baseUrl: 'https://example.org', userId: MEMBER });

  it('gives the authenticated download URL, or a thumbnail of the size asked for', () => {
    expect(mxcUrlToHttp(client, 'mxc://example.org/avatar', true)).toBe(
      'https://example.org/_matrix/client/v1/media/download/example.org/avatar?allow_redirect=true'
    );
    expect(mxcUrlToHttp(client, 'mxc://example.org/avatar', true, 32, 32, 'crop')).toBe(
      'https://example.org/_matrix/client/v1/media/thumbnail/example.org/avatar?width=32&height=32&method=crop&allow_redirect=true'
    );
  });
});

describe('room-aware agent trust', () => {
  const membershipEvent = (room: Room, userId: string, membership: 'join' | 'leave') =>
    new MatrixEvent({
      type: 'm.room.member',
      sender: userId,
      state_key: userId,
      room_id: room.roomId,
      content: { membership },
    });

  const storedRoom = () => {
    const client = createClient({ baseUrl: 'https://example.org', userId: MEMBER });
    const room = new Room('!trust:example.org', client, MEMBER);
    client.store.storeRoom(room);
    vi.spyOn(room, 'loadMembersIfNeeded').mockResolvedValue(true);
    return room;
  };

  it('updates both hooks when custom discovery settles and when the trust client disposes', async () => {
    const room = storedRoom();
    const custom = '@helper:example.org';
    const foreign = '@mindroom_helper:foreign.example';
    room.currentState.setStateEvents(
      [custom, foreign].map((id) => membershipEvent(room, id, 'join'))
    );
    const dispose = registerTrustClient(room.client);
    try {
      const { version, agent, active } = await act(async () => ({
        version: renderHook(() => useAgentTrustVersion(room.roomId)).result,
        agent: renderHook(() => ({
          custom: useRoomMindroomAgent(room, custom),
          foreign: useRoomMindroomAgent(room, foreign),
        })).result,
        active: renderHook(() => useHasActiveRoomMindroomAgent(room)).result,
      }));
      const initial = version.current;
      expect(agent.current).toEqual({ custom: false, foreign: false });
      expect(active.current).toBe(false);

      act(() => publishKnownMindroomAgents(room.client, new Set([custom, foreign])));
      expect(version.current).toBeGreaterThan(initial);
      expect(agent.current).toEqual({ custom: true, foreign: false });
      expect(active.current).toBe(true);
      expect(isRoomMindroomAgent(room, custom)).toBe(true);
      expect(isRoomMindroomAgent(room, foreign)).toBe(false);
      expect(hasActiveRoomMindroomAgent(room)).toBe(true);

      act(dispose);
      expect(agent.current).toEqual({ custom: false, foreign: false });
      expect(active.current).toBe(false);
    } finally {
      act(dispose);
    }
  });

  it.each([null, undefined])('returns false from both hooks for a %s room', (room) => {
    const { result } = renderHook(() => [
      useRoomMindroomAgent(room, '@mindroom_helper:example.org'),
      useHasActiveRoomMindroomAgent(room),
    ]);
    expect(result.current).toEqual([false, false]);
  });

  it('updates active agent presence on joins and leaves without a trust version change', async () => {
    const room = storedRoom();
    const { client } = room;
    client.reEmitter.reEmit(room, [RoomStateEvent.Events, RoomStateEvent.Members]);
    room.on(RoomStateEvent.NewMember, (_event, _state, member) => {
      client.reEmitter.reEmit(member, [RoomMemberEvent.Membership]);
    });
    const dispose = registerTrustClient(client);
    try {
      const { result } = await act(async () =>
        renderHook(() => useHasActiveRoomMindroomAgent(room))
      );
      const version = getAgentTrustVersion();
      const agent = '@mindroom_helper:example.org';
      expect(result.current).toBe(false);

      act(() => room.currentState.setStateEvents([membershipEvent(room, agent, 'join')]));
      expect(result.current).toBe(true);
      expect(getAgentTrustVersion()).toBe(version);

      act(() => room.currentState.setStateEvents([membershipEvent(room, agent, 'leave')]));
      expect(result.current).toBe(false);
      expect(getAgentTrustVersion()).toBe(version);
    } finally {
      act(dispose);
    }
  });
});
