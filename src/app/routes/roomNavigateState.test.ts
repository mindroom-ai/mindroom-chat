import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLocationRoomThreadExitTarget,
  getPendingThreadOriginFromHistoryState,
  getPreviousThreads,
  getRoomThreadExitTargetFromHistoryState,
  getRoutedPendingThreadOrigin,
  withPendingThreadOriginState,
  withPreviousThreads,
  withoutPendingThreadOriginState,
  ROOM_THREAD_EXIT_TARGET_STATE_KEY,
  setRoomThreadExitTargetForHistoryState,
  withRoomThreadExitTargetState,
} from './roomNavigateState';

const makeSessionStorage = () => {
  const store = new Map<string, string>();

  return {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, value);
    }),
  };
};

describe('roomNavigateState', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      sessionStorage: makeSessionStorage(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('embeds thread exit target metadata into router state', () => {
    expect(
      withRoomThreadExitTargetState(
        {
          source: 'timeline',
        },
        {
          exitPath: '/home/!room',
          roomId: '!room',
          threadId: '$thread',
          useHistoryBack: true,
        }
      )
    ).toEqual({
      source: 'timeline',
      [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
        exitPath: '/home/!room',
        roomId: '!room',
        threadId: '$thread',
        useHistoryBack: true,
      },
    });
  });

  it('keeps the newest twenty visits and does not accept a cross-origin address', () => {
    const visits = Array.from({ length: 21 }, (_, index) => ({
      roomId: '!room:example.org',
      threadId: `$sample-${index}`,
      sessionId: 'sample',
      path: '/home/!room%3Aexample.org',
      state: null,
    }));
    expect(getPreviousThreads(withPreviousThreads(null, visits))).toEqual(visits.slice(0, 20));
    expect(
      getPreviousThreads(withPreviousThreads(null, [{ ...visits[0]!, path: '//example.org' }]))
    ).toEqual([]);
  });

  it('reads explicit router state before falling back to keyed session storage', () => {
    expect(
      getRoomThreadExitTargetFromHistoryState({
        key: 'entry-explicit',
        usr: {
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: '/home/!room',
            roomId: '!room',
            threadId: '$thread',
            useHistoryBack: false,
          },
        },
      })
    ).toEqual({
      exitPath: '/home/!room',
      roomId: '!room',
      threadId: '$thread',
      useHistoryBack: false,
    });
  });

  it('stores and restores thread exit targets by history entry key', () => {
    expect(
      setRoomThreadExitTargetForHistoryState(
        {
          key: 'entry-session',
        },
        {
          exitPath: '/home/!room',
          roomId: '!room',
          threadId: '$thread',
          useHistoryBack: true,
        }
      )
    ).toBe(true);

    expect(
      getRoomThreadExitTargetFromHistoryState({
        key: 'entry-session',
      })
    ).toEqual({
      exitPath: '/home/!room',
      roomId: '!room',
      threadId: '$thread',
      useHistoryBack: true,
    });
  });

  it('keeps the account that recorded a thread exit target, from router state and from storage', () => {
    const target = { roomId: '!room', threadId: '$thread', sessionId: 'session-a' };
    expect(
      getRoomThreadExitTargetFromHistoryState({
        usr: { [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: target },
      })
    ).toMatchObject({ sessionId: 'session-a' });
    window.sessionStorage.setItem(
      'mindroom.roomThreadExitTarget:entry-stored-account',
      JSON.stringify(target)
    );
    expect(getRoomThreadExitTargetFromHistoryState({ key: 'entry-stored-account' })).toMatchObject({
      sessionId: 'session-a',
    });
  });

  it('does not store targets when the history entry has no key', () => {
    expect(
      setRoomThreadExitTargetForHistoryState(
        {},
        {
          roomId: '!room',
          threadId: '$thread',
        }
      )
    ).toBe(false);
    expect(getRoomThreadExitTargetFromHistoryState({})).toBeUndefined();
  });

  it('round-trips the overview origin and index in router usr state and sessionStorage', () => {
    const target = {
      exitPath: '/!space:example.org/threads/',
      roomId: '!room',
      threadId: '$thread',
      useHistoryBack: true,
      returnToOrigin: true,
      overviewHistoryIndex: 0,
    };
    expect(
      getRoomThreadExitTargetFromHistoryState({
        usr: withRoomThreadExitTargetState(undefined, target),
      })
    ).toEqual(target);

    window.sessionStorage.setItem(
      'mindroom.roomThreadExitTarget:entry-return-origin',
      JSON.stringify(target)
    );
    expect(getRoomThreadExitTargetFromHistoryState({ key: 'entry-return-origin' })).toEqual(target);
  });

  it('carries a pending origin only in router state, and removes it without altering other state', () => {
    const pending = {
      roomId: '!room',
      eventId: '$event',
      exitPath: '/threads/',
      sessionId: 'a',
      overviewHistoryIndex: 2,
    };
    const state = withPendingThreadOriginState({ source: 'mention' }, pending);
    const location = {
      pathname: '/home/!room/%24event',
      search: '',
      hash: '',
      key: 'pending',
      state,
    };
    expect(getRoutedPendingThreadOrigin(location)).toEqual(pending);
    expect(
      getRoutedPendingThreadOrigin({ ...location, pathname: '/home/!room/$other' })
    ).toBeUndefined();
    expect(getPendingThreadOriginFromHistoryState({ key: location.key })).toBeUndefined();
    expect(withoutPendingThreadOriginState(state)).toEqual({ source: 'mention' });
    expect(getPendingThreadOriginFromHistoryState({ usr: state })).toEqual(pending);
    expect(window.sessionStorage.setItem).not.toHaveBeenCalled();
  });

  it('only reads browser exit state when it belongs to the supplied location', () => {
    const target = { roomId: '!room', threadId: '$root', exitPath: '/threads/' };
    const location = {
      pathname: '/home/!room/',
      search: '?threadId=$root',
      hash: '',
      key: 'current',
      state: null,
    };
    const usr = withRoomThreadExitTargetState(null, target);
    Object.assign(window, { history: { state: { key: 'other', usr } } });
    expect(getLocationRoomThreadExitTarget(location)).toBeUndefined();
    Object.assign(window, { history: { state: { key: location.key, usr } } });
    expect(getLocationRoomThreadExitTarget(location)).toMatchObject(target);
  });
});
