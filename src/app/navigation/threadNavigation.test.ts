import { describe, expect, it, vi } from 'vitest';
import type { MatrixClient } from 'matrix-js-sdk';
import type { NavigateOptions } from 'react-router-dom';
import {
  getHomeRoomReveal,
  getPreviousThreads,
  getRoomThreadExitTargetFromHistoryState,
  ROOM_THREAD_EXIT_TARGET_STATE_KEY,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';
import { isReturnToRoom } from '../routes/historyStack';
import { threadListOrderAt, withThreadListOrder } from './threadListOrder';
import {
  navigateToRoomThread,
  recordPreviousThread,
  type NavigateRoomThreadDirect,
} from './threadNavigation';

it('saves the exit, sidebar intent and list visit without copying unrelated history state', () => {
  const roomId = '!room:example.org';
  const threadId = '$thread';
  const sessionId = 'sample-session';
  const mx = { getRoom: () => null } as unknown as MatrixClient;
  const exit = { roomId, threadId, sessionId, exitPath: '/home/!room:example.org' };
  const order = [{ roomId, threadId }];
  const sourceState = withThreadListOrder(
    mx,
    { homeRoomReveal: 'preserve', unrelated: { sample: true } },
    order
  );
  const state = recordPreviousThread(
    {
      mx,
      roomToParents: new Map(),
      directRooms: new Set(),
      location: {
        pathname: exit.exitPath,
        search: '?threadId=%24thread',
        hash: '',
        key: 'sample',
        state: withRoomThreadExitTargetState(sourceState, exit),
      },
    },
    sessionId,
    null
  );
  const [previous] = getPreviousThreads(state);
  expect(getRoomThreadExitTargetFromHistoryState({ usr: previous?.state })).toMatchObject(exit);
  expect(getHomeRoomReveal(previous?.state)).toBe('preserve');
  expect(threadListOrderAt(mx, previous?.state)).toBe(order);
  expect(previous?.state).not.toHaveProperty('unrelated');
});

describe('navigateToRoomThread', () => {
  it('seeds pushed thread opens with an exit target and persists it after navigation', () => {
    const scheduled: (() => void)[] = [];
    let historyState: { key: string; usr?: unknown } = { key: 'previous' };
    const navigateRoomThreadDirect = vi.fn<NavigateRoomThreadDirect>(
      (_room, _thread, _event, opts) => {
        historyState = { key: 'thread-navigation-test-pushed', usr: opts?.state };
      }
    );

    navigateToRoomThread({
      roomId: '!room:example.org',
      threadId: '$thread',
      eventId: '$reply',
      navigateRoomThreadDirect,
      location: { pathname: '/home/!room:example.org', search: '?filter=open', hash: '#reply' },
      getHistoryState: () => historyState,
      schedule: (callback) => {
        scheduled.push(callback);
      },
      isNativeIOSDevice: () => false,
      replaceHistoryState: () => undefined,
    });

    expect(navigateRoomThreadDirect).toHaveBeenCalledWith(
      '!room:example.org',
      '$thread',
      '$reply',
      {
        state: {
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: '/home/!room:example.org?filter=open#reply',
            roomId: '!room:example.org',
            threadId: '$thread',
            useHistoryBack: true,
          },
        },
      }
    );
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toBeTypeOf('function');

    scheduled[0]!();
    expect(getRoomThreadExitTargetFromHistoryState({ key: historyState.key })).toEqual({
      exitPath: '/home/!room:example.org?filter=open#reply',
      roomId: '!room:example.org',
      threadId: '$thread',
      useHistoryBack: true,
    });
  });

  it('records returnToOrigin on the exit target and strips it from router navigate options', () => {
    const navigateRoomThreadDirect = vi.fn();
    navigateToRoomThread({
      roomId: '!room:example.org',
      threadId: '$thread',
      opts: { returnToOrigin: true },
      navigateRoomThreadDirect,
      location: { pathname: '/!space:example.org/threads/', search: '', hash: '' },
      getHistoryState: () => ({ key: 'thread-navigation-test-return-origin', idx: 0 }),
      schedule: () => undefined,
      isNativeIOSDevice: () => false,
      replaceHistoryState: () => undefined,
    });

    const passedOpts = navigateRoomThreadDirect.mock.calls[0]?.[3] as Record<string, unknown>;
    expect(passedOpts).not.toHaveProperty('returnToOrigin');
    expect(passedOpts).toEqual({
      state: {
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          exitPath: '/!space:example.org/threads/',
          roomId: '!room:example.org',
          threadId: '$thread',
          useHistoryBack: true,
          returnToOrigin: true,
          overviewHistoryIndex: 0,
        },
      },
    });
  });

  it('records the account that opened the thread in its exit target', () => {
    const navigateRoomThreadDirect = vi.fn();
    navigateToRoomThread({
      roomId: '!room:example.org',
      threadId: '$thread',
      navigateRoomThreadDirect,
      location: { pathname: '/home/!room:example.org', search: '', hash: '' },
      getHistoryState: () => ({ key: 'thread-navigation-test-account' }),
      schedule: () => undefined,
      isNativeIOSDevice: () => true,
      replaceHistoryState: () => undefined,
      getSessionId: () => 'session-a',
    });
    expect(navigateRoomThreadDirect.mock.calls[0]?.[3]).toMatchObject({
      state: { [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: { sessionId: 'session-a' } },
    });
  });

  it('preserves existing navigate state when adding the exit target', () => {
    const navigateRoomThreadDirect = vi.fn();
    const opts: NavigateOptions = { state: { source: 'test-suite' } };

    navigateToRoomThread({
      roomId: '!room:example.org',
      threadId: '$thread',
      opts,
      navigateRoomThreadDirect,
      location: { pathname: '/home/!room:example.org', search: '', hash: '' },
      schedule: () => undefined,
      isNativeIOSDevice: () => false,
      getHistoryState: () => null,
      replaceHistoryState: () => undefined,
    });

    expect(navigateRoomThreadDirect).toHaveBeenCalledWith(
      '!room:example.org',
      '$thread',
      undefined,
      {
        state: {
          source: 'test-suite',
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: '/home/!room:example.org',
            roomId: '!room:example.org',
            threadId: '$thread',
            useHistoryBack: true,
          },
        },
      }
    );
  });

  it('marks native iOS thread opens to use the exact exit path instead of history back', () => {
    const navigateRoomThreadDirect = vi.fn();

    navigateToRoomThread({
      roomId: '!room:example.org',
      threadId: '$thread',
      navigateRoomThreadDirect,
      location: { pathname: '/home/!room:example.org', search: '', hash: '' },
      schedule: () => undefined,
      isNativeIOSDevice: () => true,
      getHistoryState: () => null,
      replaceHistoryState: () => undefined,
    });

    expect(navigateRoomThreadDirect).toHaveBeenCalledWith(
      '!room:example.org',
      '$thread',
      undefined,
      {
        state: {
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: '/home/!room:example.org',
            roomId: '!room:example.org',
            threadId: '$thread',
            useHistoryBack: false,
          },
        },
      }
    );
  });

  it('does not seed replace navigations', () => {
    const navigateRoomThreadDirect = vi.fn();
    const schedule = vi.fn();
    const opts: NavigateOptions = { replace: true };

    navigateToRoomThread({
      roomId: '!room:example.org',
      threadId: '$thread',
      opts,
      navigateRoomThreadDirect,
      schedule,
    });

    expect(navigateRoomThreadDirect).toHaveBeenCalledWith(
      '!room:example.org',
      '$thread',
      undefined,
      opts
    );
    expect(schedule).not.toHaveBeenCalled();
  });

  it.each([
    ['latest in the side question', '!room:example.org', '$side', true, true],
    ['a pushed reply jump', '!room:example.org', '$side', false, false],
    ['a replacement in another room', '!other:example.org', '$side', true, false],
    ['a replacement in another thread', '!room:example.org', '$ordinary-fork', true, false],
  ] as const)(
    'handles a side-question exit for %s',
    (_label, roomId, threadId, replace, preserves) => {
      const origin = {
        roomId: '!room:example.org',
        threadId: '$side',
        returnToForkSource: true,
        exitPath: '/home/!room:example.org/?threadId=$parent',
      } as const;
      const source = {
        pathname: '/home/!room:example.org/$older-reply',
        search: '?threadId=$side',
        hash: '',
        key: 'side-question',
        state: withRoomThreadExitTargetState(null, origin),
      };
      const navigateRoomThreadDirect = vi.fn<NavigateRoomThreadDirect>();
      navigateToRoomThread({
        roomId,
        threadId,
        eventId: replace ? undefined : '$reply',
        opts: { replace, preserveOverviewOrigin: true, preserveRoomOrigin: threadId !== '$side' },
        navigateRoomThreadDirect,
        location: source,
        overviewRoute: {
          mx: { getRoom: () => null } as unknown as MatrixClient,
          roomToParents: new Map(),
          directRooms: new Set(),
          location: source,
        },
        getHistoryState: () => null,
        schedule: () => undefined,
        replaceHistoryState: () => undefined,
        isNativeIOSDevice: () => false,
      });
      const opts = navigateRoomThreadDirect.mock.calls[0]?.[3];
      const exit = getRoomThreadExitTargetFromHistoryState({ usr: opts?.state });
      expect(Boolean(opts?.replace)).toBe(replace);
      if (preserves) expect(exit).toMatchObject(origin);
      else expect(exit?.returnToForkSource).toBeUndefined();
      if (!replace) expect(exit?.exitPath).toBe(`${source.pathname}${source.search}`);
    }
  );

  it('caches a same-overview replacement only for the entry that committed it', () => {
    const roomId = '!room:example.org';
    const origin = {
      roomId,
      threadId: '$a',
      exitPath: '/threads/?filter=open',
      returnToOrigin: true,
      sessionId: 'a',
      useHistoryBack: false,
    };
    const location = {
      key: 'entry-a',
      state: withRoomThreadExitTargetState(null, origin),
      pathname: '/home/!room:example.org/',
      search: '?threadId=%24a',
      hash: '',
    };
    const mx = {
      getRoom: () => ({ getMyMembership: () => 'join', isSpaceRoom: () => false }),
    } as unknown as MatrixClient;
    const overviewRoute = {
      location,
      mx,
      roomToParents: new Map(),
      directRooms: new Set<string>(),
    };
    const scheduled: (() => void)[] = [];
    let historyState: { key: string; usr?: unknown } = { key: location.key, usr: location.state };
    const direct = vi.fn<NavigateRoomThreadDirect>((_room, thread, _event, opts) => {
      historyState = { key: `replacement-${thread}`, usr: opts?.state };
    });
    const open = (threadId: string, preserveOverviewOrigin?: boolean) =>
      navigateToRoomThread({
        roomId,
        threadId,
        location,
        overviewRoute,
        opts: { preserveOverviewOrigin },
        navigateRoomThreadDirect: direct,
        getSessionId: () => 'a',
        getHistoryState: () => historyState,
        isNativeIOSDevice: () => false,
        schedule: (cb) => {
          scheduled.push(cb);
        },
      });

    open('$b');
    expect(direct.mock.lastCall?.[3]?.replace).toBeUndefined();
    expect(getRoomThreadExitTargetFromHistoryState(historyState)?.returnToOrigin).toBeUndefined();
    scheduled.shift()?.();

    open('$b', true);
    expect(direct).toHaveBeenLastCalledWith(roomId, '$b', undefined, {
      replace: true,
      state: withRoomThreadExitTargetState(null, { ...origin, threadId: '$b' }),
    });
    open('$c', true);
    scheduled.shift()?.();
    expect(getRoomThreadExitTargetFromHistoryState({ key: historyState.key })).toBeUndefined();
    scheduled.shift()?.();
    expect(getRoomThreadExitTargetFromHistoryState({ key: historyState.key })).toEqual({
      ...origin,
      threadId: '$c',
    });
  });

  // A step back (the browser's Back) to the room at an event of the thread that is opened from it
  // shows the room: `RETURN_TO_ROOM_STATE`.
  const EVENT_PAGE = '/home/!room%3Aexample.org/%24reply';
  const open = (
    pathname = EVENT_PAGE,
    search = '',
    opts?: NavigateOptions,
    usr: Record<string, unknown> = { openedFromOutside: true },
    replaceHistoryState: (state: unknown) => void = () => undefined
  ) => {
    const calls: string[] = [];
    const written: unknown[] = [];
    navigateToRoomThread({
      roomId: '!room:example.org',
      threadId: '$thread',
      opts,
      navigateRoomThreadDirect: () => calls.push('navigate'),
      location: { pathname, search, hash: '' },
      getHistoryState: () => ({ key: 'left', idx: 3, usr }),
      replaceHistoryState: (state) => {
        calls.push('mark');
        written.push(state);
        replaceHistoryState(state);
      },
      schedule: () => undefined,
    });
    return { calls, written };
  };

  it('marks the room at an event as a return to the room, before the thread leaves it', () => {
    const { calls, written } = open();

    expect(calls).toEqual(['mark', 'navigate']);
    expect(written).toEqual([
      { key: 'left', idx: 3, usr: { openedFromOutside: true, returnedToRoom: true } },
    ]);
    expect(isReturnToRoom((written[0] as { usr: unknown }).usr)).toBe(true);
    // The room at an event in a space.
    const inSpace = '/!space%3Aexample.org/!room%3Aexample.org/%24reply';
    expect(open(inSpace).calls).toEqual(['mark', 'navigate']);
  });

  it('opens the thread all the same when the browser refuses the mark', () => {
    const refuse = () => {
      throw new DOMException('Too many calls to the History API', 'SecurityError');
    };

    expect(open(EVENT_PAGE, '', undefined, {}, refuse).calls).toEqual(['mark', 'navigate']);
  });

  it.each<[string, string, string, NavigateOptions?, Record<string, unknown>?]>([
    ['the room without an event', '/home/!room%3Aexample.org/', ''],
    ['an event of another room', '/home/!other%3Aexample.org/%24reply', ''],
    ['an event in an open thread', EVENT_PAGE, '?threadId=%24other'],
    ['a page that asks for its event in the room', EVENT_PAGE, '?focusEvent=1'],
    ['the page the thread takes the place of', EVENT_PAGE, '', { replace: true }],
    ['a page that has the mark', EVENT_PAGE, '', undefined, { returnedToRoom: true }],
  ])('leaves %s as it is', (_page, pathname, search, opts, usr) => {
    expect(open(pathname, search, opts, usr).calls).toEqual(['navigate']);
  });
});
