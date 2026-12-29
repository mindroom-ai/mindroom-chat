import { MatrixEvent } from 'matrix-js-sdk';
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Location, NavigateOptions } from 'react-router-dom';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import {
  getActivityRoomPath,
  getDirectRoomPath,
  getHomeRoomPath,
  getSpaceRoomPath,
  getThreadsRoomPath,
  withSearchParam,
} from '../routes/pathUtils';
import { useRoomNavigate } from './useRoomNavigate';
import { KeptOverviewLinksContext } from './secondThread';
import {
  getPendingThreadOriginFromHistoryState,
  getRoomThreadExitTargetFromHistoryState,
  ROOM_THREAD_EXIT_TARGET_STATE_KEY,
  withPendingThreadOriginState,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';

const location = vi.hoisted((): Location<unknown> => ({
  pathname: '/home/!room:example.org',
  search: '',
  hash: '',
  key: 'room-entry',
  state: null,
}));

const mocks = vi.hoisted(() => ({
  isNativeIOS: vi.fn(() => false),
  navigate: vi.fn(),
  roomToParentsAtom: Symbol('roomToParentsAtom'),
  mDirectAtom: Symbol('mDirectAtom'),
  settingsAtom: Symbol('settingsAtom'),
  roomToParents: new Map<string, Set<string>>(),
  mDirects: new Set<string>(),
  spaces: new Set<string>(),
  developerTools: false,
  selectedSpace: undefined as string | undefined,
  // The route's `:roomIdOrAlias` segment, and whether the route is in the Direct section.
  routeRoom: undefined as string | undefined,
  directSelected: false,
  // The section the route is in when it is Activity or Threads.
  activitySelected: false,
  threadsSelected: false,
  aliases: new Map<string, string>(),
  // The canonical alias of a room that has one, and this account's membership of a room the
  // client holds with one; a room in neither is as the tests before these had it.
  canonicalAliases: new Map<string, string>(),
  memberships: new Map<string, string>(),
  mx: {
    fetchRoomEvent: vi.fn(),
    getRoom: (roomId: string) => {
      const membership = mocks.memberships.get(roomId);
      return {
        roomId,
        isSpaceRoom: () => mocks.spaces.has(roomId),
        getThread: () => undefined,
        findEventById: (id: string) =>
          id === '$in-a'
            ? new MatrixEvent({
                event_id: id,
                content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$a' } },
              })
            : undefined,
        getMyMembership: () => membership ?? 'join',
      };
    },
  },
  historyState: { idx: 1, key: 'room-entry' },
  replaceState: vi.fn(),
  location,
}));

vi.stubGlobal('window', {
  history: {
    state: mocks.historyState,
    replaceState: mocks.replaceState,
  },
});

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
    useLocation: () => mocks.location,
  };
});

// The route's room segment, decoded as the hook gives it.
vi.mock('./useRoomRouteParams', () => ({
  useRoomRouteParams: () => ({ roomIdOrAlias: mocks.routeRoom }),
}));

vi.mock('../routes/historyStack', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/historyStack')>()),
  currentHistoryLocation: () => mocks.location,
}));

vi.mock('jotai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jotai')>();

  return {
    ...actual,
    useAtomValue: (atom: unknown) => {
      if (atom === mocks.roomToParentsAtom) return mocks.roomToParents;
      if (atom === mocks.mDirectAtom) return mocks.mDirects;
      throw new Error('Unexpected atom');
    },
  };
});

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => mocks.mx,
}));

vi.mock('./useSelectedSpace', () => ({
  useSelectedSpace: () => mocks.selectedSpace,
}));

vi.mock('../routes/useDirectSelected', () => ({
  useDirectSelected: () => mocks.directSelected,
}));

vi.mock('../routes/useActivitySelected', () => ({
  useActivitySelected: () => mocks.activitySelected,
}));

vi.mock('../routes/useThreadsSelected', () => ({
  useThreadsSelected: () => mocks.threadsSelected,
}));

vi.mock('../preferences/settings', () => ({
  settingsAtom: mocks.settingsAtom,
}));

vi.mock('../preferences/useSetting', () => ({
  useSetting: () => [mocks.developerTools],
}));

vi.mock('../matrix/state/roomToParents', () => ({
  roomToParentsAtom: mocks.roomToParentsAtom,
}));

vi.mock('../matrix/state/mDirectList', () => ({
  mDirectAtom: mocks.mDirectAtom,
}));

vi.mock('../matrix/matrix', () => ({
  getCanonicalAliasOrRoomId: (_mx: unknown, roomId: string) =>
    mocks.canonicalAliases.get(roomId) ?? roomId,
  resolveKnownRoomId: (_mx: unknown, address?: string) =>
    address?.startsWith('#') ? mocks.aliases.get(address) : address,
  isRoomAlias: (id: string) => id.startsWith('#'),
}));

vi.mock('../matrix/room', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/room')>()),
}));

vi.mock('../native/nativeSso', () => ({
  isMobileTouchPlatform: mocks.isNativeIOS,
  isNativeIOS: mocks.isNativeIOS,
}));

type HarnessProps = {
  onRender: (value: ReturnType<typeof useRoomNavigate>) => void;
};

function Harness({ onRender }: HarnessProps) {
  onRender(useRoomNavigate());
  return null;
}

const renderHookHarness = (
  size = ScreenSize.Desktop,
  keptOverviewLinks = false
): {
  getSnapshot: () => ReturnType<typeof useRoomNavigate>;
  renderer: ReactTestRenderer;
} => {
  let latestValue: ReturnType<typeof useRoomNavigate> | undefined;
  let renderer: ReactTestRenderer | undefined;

  act(() => {
    renderer = create(
      React.createElement(
        ScreenSizeProvider,
        { value: size },
        React.createElement(
          KeptOverviewLinksContext.Provider,
          { value: keptOverviewLinks },
          React.createElement(Harness, {
            onRender: (value) => {
              latestValue = value;
            },
          })
        )
      )
    );
  });

  return {
    getSnapshot: () => {
      if (!latestValue) {
        throw new Error('Hook snapshot was not captured');
      }

      return latestValue;
    },
    renderer: renderer as ReactTestRenderer,
  };
};

describe('useRoomNavigate', () => {
  afterEach(() => {
    mocks.isNativeIOS.mockReset();
    mocks.isNativeIOS.mockReturnValue(false);
    mocks.navigate.mockReset();
    mocks.mx.fetchRoomEvent.mockReset();
    mocks.replaceState.mockReset();
    mocks.roomToParents.clear();
    mocks.mDirects.clear();
    mocks.spaces.clear();
    mocks.developerTools = false;
    mocks.selectedSpace = undefined;
    mocks.routeRoom = undefined;
    mocks.directSelected = false;
    mocks.activitySelected = false;
    mocks.threadsSelected = false;
    mocks.aliases.clear();
    mocks.canonicalAliases.clear();
    mocks.memberships.clear();
    mocks.historyState = { idx: 1, key: 'room-entry' };
    Object.assign(window.history, { state: mocks.historyState });
    mocks.location.pathname = '/home/!room:example.org';
    mocks.location.search = '';
    mocks.location.hash = '';
    mocks.location.state = null;
    Reflect.deleteProperty(window, 'mindroomDesktop');
  });

  describe('in-thread links that opt into an overview origin', () => {
    const roomA = '!room:example.org';
    const roomB = '!target:example.org';
    const space = '!space:example.org';
    const alias = '#space:example.org';
    const spaceThreads = (address: string) => `/${encodeURIComponent(address)}/threads/`;
    const optIn = { preserveOverviewOrigin: true };
    const openFrom = (exitPath: string, threadId = '$a', sessionId?: string) => {
      mocks.location.search = '?threadId=%24a';
      mocks.location.state = withRoomThreadExitTargetState(null, {
        roomId: roomA,
        threadId,
        exitPath,
        returnToOrigin: true,
        overviewHistoryIndex: 0,
        useHistoryBack: false,
        sessionId,
      });
    };
    const lastOptions = () => mocks.navigate.mock.lastCall?.[1] as NavigateOptions | undefined;

    it.each([ScreenSize.Desktop, ScreenSize.Mobile])(
      'does not inherit the overview for a plain navigation (%s)',
      (size) => {
        mocks.memberships.set(roomB, 'join');
        openFrom('/threads/');
        const { getSnapshot, renderer } = renderHookHarness(size);
        const { navigateRoom, navigateRoomThread } = getSnapshot();
        navigateRoomThread(roomB, '$b');
        expect(lastOptions()?.replace).not.toBe(true);
        expect(
          getRoomThreadExitTargetFromHistoryState({ usr: lastOptions()?.state })
        ).toMatchObject({
          exitPath: '/home/!room:example.org?threadId=%24a',
        });
        expect(
          getRoomThreadExitTargetFromHistoryState({ usr: lastOptions()?.state })?.returnToOrigin
        ).toBeUndefined();
        navigateRoom(roomB, '$event');
        expect(lastOptions()?.replace).not.toBe(true);
        expect(
          getPendingThreadOriginFromHistoryState({ usr: lastOptions()?.state })
        ).toBeUndefined();
        act(() => renderer.unmount());
      }
    );

    it.each([
      ['/threads/', true, false, true],
      [spaceThreads(space), true, false, true],
      [spaceThreads(space), false, false, false],
      [spaceThreads(space), true, true, false],
      [spaceThreads(space), false, true, false],
      [spaceThreads(space), true, false, false],
    ] as const)(
      'seeds the overview only for eligible side links (%s, in Space=%s, outside=%s, enabled=%s)',
      (path, inSpace, outside, active) => {
        mocks.historyState.idx = 4;
        mocks.location.pathname = path;
        mocks.location.search = outside ? '?needsYouOutside=1' : '?search=ink';
        mocks.memberships.set(roomB, 'join');
        if (inSpace) mocks.roomToParents.set(roomB, new Set([space]));
        const { getSnapshot, renderer } = renderHookHarness(
          ScreenSize.Desktop,
          active || !inSpace || outside
        );
        const { navigateRoom, navigateRoomThread } = getSnapshot();
        navigateRoomThread(roomB, '$b', '$reply', optIn);
        expect(lastOptions()?.replace).not.toBe(true);
        const target = getRoomThreadExitTargetFromHistoryState({ usr: lastOptions()?.state });
        expect(target?.returnToOrigin === true).toBe(active);
        navigateRoom(roomB, '$reply', optIn);
        const pending = getPendingThreadOriginFromHistoryState({ usr: lastOptions()?.state });
        if (active) {
          expect(target).toMatchObject({ exitPath: `${path}?search=ink`, overviewHistoryIndex: 4 });
          expect(pending).toMatchObject({
            exitPath: `${path}?search=ink`,
            overviewHistoryIndex: 4,
            eventId: '$reply',
            roomId: roomB,
          });
          expect(lastOptions()?.replace).not.toBe(true);
        } else expect(pending).toBeUndefined();
        act(() => renderer.unmount());
      }
    );

    it.each([
      ['/threads/', true, true, 'join', true],
      [spaceThreads(alias), true, false, 'join', true],
      [spaceThreads(space), true, false, 'join', true],
      [spaceThreads(space), false, false, 'join', false],
      [spaceThreads(space), true, true, 'join', false],
      [`${spaceThreads(space)}?needsYouOutside=1`, true, false, 'join', false],
      ['/threads/', true, false, 'invite', false],
      ['/activity/', true, false, 'join', false],
    ] as const)(
      'on %s (same Space=%s, DM=%s, membership=%s) inherits=%s',
      (path, inSpace, dm, membership, eligible) => {
        mocks.historyState.idx = 4;
        mocks.aliases.set(alias, space);
        mocks.memberships.set(roomB, membership);
        mocks.roomToParents.set(roomA, new Set([space]));
        if (inSpace) mocks.roomToParents.set(roomB, new Set([space]));
        if (dm) mocks.mDirects.add(roomB);
        openFrom(path);
        const { getSnapshot, renderer } = renderHookHarness();
        const { navigateRoom, navigateRoomThread } = getSnapshot();

        navigateRoomThread(roomB, '$b', undefined, optIn);
        expect(lastOptions()?.replace).not.toBe(true);
        const target = getRoomThreadExitTargetFromHistoryState({ usr: lastOptions()?.state });
        expect(target?.returnToOrigin === true).toBe(eligible);
        if (eligible)
          expect(target).toMatchObject({
            roomId: roomB,
            threadId: '$b',
            exitPath: path,
            useHistoryBack: false,
            overviewHistoryIndex: 0,
          });

        navigateRoom(roomB, '$event', optIn);
        expect(lastOptions()?.replace).not.toBe(true);
        const pending = getPendingThreadOriginFromHistoryState({ usr: lastOptions()?.state });
        if (eligible)
          expect(pending).toMatchObject({
            roomId: roomB,
            eventId: '$event',
            exitPath: path,
            useHistoryBack: false,
            overviewHistoryIndex: 0,
          });
        else expect(pending).toBeUndefined();
        renderer.unmount();
      }
    );

    it.each([
      ['thread', 4, 3],
      ['event', 4, 3],
      ['thread', 0, undefined],
    ] as const)('inherits the legacy overview on %s navigation at index %i', (link, idx, index) => {
      mocks.historyState.idx = idx;
      mocks.memberships.set(roomB, 'join');
      mocks.location.search = '?threadId=%24a';
      mocks.location.state = withRoomThreadExitTargetState(null, {
        roomId: roomA,
        threadId: '$a',
        exitPath: '/threads/',
        returnToOrigin: true,
      });
      const { getSnapshot, renderer } = renderHookHarness();
      const { navigateRoom, navigateRoomThread } = getSnapshot();
      if (link === 'thread') navigateRoomThread(roomB, '$b', undefined, optIn);
      else navigateRoom(roomB, '$event', optIn);

      const readOrigin =
        link === 'thread'
          ? getRoomThreadExitTargetFromHistoryState
          : getPendingThreadOriginFromHistoryState;
      const origin = readOrigin({ usr: lastOptions()?.state });
      expect(lastOptions()?.replace).not.toBe(true);
      expect(origin?.exitPath).toBe('/threads/');
      expect(origin?.overviewHistoryIndex).toBe(index);
      act(() => renderer.unmount());
    });

    it('replaces navigations within the same thread without losing the overview', () => {
      mocks.memberships.set(roomA, 'join');
      openFrom('/threads/');
      const { getSnapshot, renderer } = renderHookHarness();
      const { navigateRoom, navigateRoomThread } = getSnapshot();
      navigateRoomThread(roomA, '$a', '$reply', optIn);
      expect(lastOptions()?.replace).toBe(true);
      expect(getRoomThreadExitTargetFromHistoryState({ usr: lastOptions()?.state })).toMatchObject({
        exitPath: '/threads/',
        returnToOrigin: true,
      });
      navigateRoom(roomA, '$in-a', optIn);
      expect(lastOptions()?.replace).toBe(true);
      expect(mocks.mx.fetchRoomEvent).not.toHaveBeenCalled();
      renderer.unmount();
    });

    it.each([
      ['$a', true],
      ['$b', undefined],
    ] as const)(
      'uses a fetched reply’s root %s to decide whether to replace',
      async (root, replace) => {
        mocks.memberships.set(roomA, 'join');
        mocks.mx.fetchRoomEvent.mockResolvedValue({
          content: { 'm.relates_to': { rel_type: 'm.thread', event_id: root } },
        });
        openFrom('/threads/');
        const { getSnapshot, renderer } = renderHookHarness();
        await act(async () => getSnapshot().navigateRoom(roomA, '$older', optIn));
        expect(mocks.mx.fetchRoomEvent).toHaveBeenCalledExactlyOnceWith(roomA, '$older');
        expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
          withSearchParam(getHomeRoomPath(roomA, '$older'), { threadId: root }),
          expect.any(Object)
        );
        expect(lastOptions()?.replace).toBe(replace);
        renderer.unmount();
      }
    );

    it('does not open an unresolved link after leaving its history entry', async () => {
      mocks.memberships.set(roomA, 'join');
      mocks.mx.fetchRoomEvent.mockResolvedValue({
        content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$a' } },
      });
      openFrom('/threads/');
      const { getSnapshot, renderer } = renderHookHarness();
      await act(async () => {
        getSnapshot().navigateRoom(roomA, '$older', optIn);
        Object.assign(window.history, { state: { key: 'new-entry' } });
      });
      expect(mocks.mx.fetchRoomEvent).toHaveBeenCalledOnce();
      expect(mocks.navigate).not.toHaveBeenCalled();
      renderer.unmount();
    });

    it('continues replacing the open thread for both kinds of link on phones', () => {
      mocks.memberships.set(roomB, 'join');
      openFrom('/threads/');
      const { getSnapshot, renderer } = renderHookHarness(ScreenSize.Mobile);
      const { navigateRoom, navigateRoomThread } = getSnapshot();
      navigateRoomThread(roomB, '$b', undefined, optIn);
      expect(lastOptions()?.replace).toBe(true);
      navigateRoom(roomB, '$event', optIn);
      expect(lastOptions()?.replace).toBe(true);
      renderer.unmount();
    });

    it('keeps a history entry for a direct thread hop in narrow Electron', () => {
      Object.defineProperty(window, 'mindroomDesktop', { configurable: true, value: {} });
      mocks.memberships.set(roomB, 'join');
      openFrom('/threads/');
      const { getSnapshot, renderer } = renderHookHarness(ScreenSize.Mobile);
      getSnapshot().navigateRoomThread(roomB, '$b', undefined, optIn);
      expect(lastOptions()?.replace).not.toBe(true);
      renderer.unmount();
    });

    it('never inherits for an explicit room open, plain room link, or another thread/account', () => {
      mocks.memberships.set(roomB, 'join');
      const { getSnapshot, renderer } = renderHookHarness();
      const { navigateRoom, navigateRoomThread } = getSnapshot();
      openFrom('/threads/');
      navigateRoom(roomB, '$event');
      expect(lastOptions()).toBeUndefined();
      navigateRoom(roomB, undefined, optIn);
      expect(lastOptions()).toEqual({});
      openFrom('/threads/', '$other');
      navigateRoomThread(roomB, '$b', undefined, optIn);
      expect(lastOptions()?.replace).toBeUndefined();
      openFrom('/threads/', '$a', 'another-account');
      navigateRoom(roomB, '$event', optIn);
      expect(lastOptions()).toEqual({});
      renderer.unmount();
    });

    it.each([undefined, '$reply'])(
      'promotes the routed event even when the thread permalink event is %s',
      (eventId) => {
        mocks.memberships.set(roomB, 'join');
        mocks.location.pathname = getHomeRoomPath(roomB, '$routed');
        mocks.location.state = withPendingThreadOriginState(
          { source: 'mention' },
          {
            roomId: roomB,
            eventId: '$routed',
            exitPath: '/threads/',
            overviewHistoryIndex: 0,
            overviewCard: 'opening-card',
          }
        );
        const { getSnapshot, renderer } = renderHookHarness();
        const replace = {
          ...optIn,
          replace: true,
          resolvingRoomEventRoute: true,
          state: mocks.location.state,
        };
        getSnapshot().navigateRoomThread(roomB, '$root', eventId, replace);
        expect(lastOptions()).toMatchObject({ replace: true, state: { source: 'mention' } });
        expect(lastOptions()).not.toHaveProperty('resolvingRoomEventRoute');
        expect(
          getPendingThreadOriginFromHistoryState({ usr: lastOptions()?.state })
        ).toBeUndefined();
        expect(
          getRoomThreadExitTargetFromHistoryState({ usr: lastOptions()?.state })
        ).toMatchObject({
          threadId: '$root',
          roomId: roomB,
          exitPath: '/threads/',
          returnToOrigin: true,
          overviewHistoryIndex: 0,
          overviewCard: 'opening-card',
        });
        renderer.unmount();
      }
    );

    it('preserves Jump to Latest and same-Space recovery but drops the origin on cross-Space recovery', () => {
      openFrom(spaceThreads(space));
      mocks.memberships.set(roomA, 'join');
      mocks.memberships.set(roomB, 'join');
      mocks.roomToParents.set(roomA, new Set([space]));
      mocks.roomToParents.set(roomB, new Set([space]));
      const { getSnapshot, renderer } = renderHookHarness();
      const replace = { ...optIn, replace: true };
      for (const roomId of [roomA, roomB]) {
        getSnapshot().navigateRoomThread(roomId, '$a', undefined, replace);
        expect(
          getRoomThreadExitTargetFromHistoryState({ usr: lastOptions()?.state })
        ).toMatchObject({
          roomId,
          threadId: '$a',
          exitPath: spaceThreads(space),
          returnToOrigin: true,
        });
      }
      mocks.roomToParents.delete(roomB);
      getSnapshot().navigateRoomThread(roomB, '$a', undefined, replace);
      expect(lastOptions()).toEqual({ replace: true });
      renderer.unmount();
    });
  });

  it('marks pushed thread opens for history back without rewriting the current entry', () => {
    const roomId = '!room:example.org';
    const threadId = '$thread';
    const eventId = '$reply';
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoomThread(roomId, threadId, eventId);
    });

    const threadEventRoomPath = getHomeRoomPath(roomId, eventId);

    expect(mocks.navigate).toHaveBeenNthCalledWith(
      1,
      withSearchParam(threadEventRoomPath, { threadId }),
      {
        state: {
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: '/home/!room:example.org',
            roomId,
            threadId,
            useHistoryBack: true,
          },
        },
      }
    );
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.replaceState).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('skips pre-seeding when thread navigation already replaces the current history entry', () => {
    const roomId = '!room:example.org';
    const threadId = '$thread';
    const opts: NavigateOptions = { replace: true };
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoomThread(roomId, threadId, undefined, opts);
    });

    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith(
      withSearchParam(getHomeRoomPath(roomId), { threadId }),
      opts
    );

    renderer.unmount();
  });

  it('preserves existing navigate state when marking a thread exit target', () => {
    const roomId = '!room:example.org';
    const threadId = '$thread';
    const eventId = '$reply';
    const opts: NavigateOptions = {
      state: {
        source: 'test-suite',
      },
    };
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoomThread(roomId, threadId, eventId, opts);
    });

    expect(mocks.navigate).toHaveBeenCalledWith(
      withSearchParam(getHomeRoomPath(roomId, eventId), { threadId }),
      {
        state: {
          source: 'test-suite',
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: '/home/!room:example.org',
            roomId,
            threadId,
            useHistoryBack: true,
          },
        },
      }
    );

    renderer.unmount();
  });

  it('can navigate directly to a thread route without pre-seeding the current history entry', () => {
    const roomId = '!room:example.org';
    const threadId = '$thread';
    const eventId = '$reply';
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoomThreadDirect(roomId, threadId, eventId);
    });

    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith(
      withSearchParam(getHomeRoomPath(roomId, eventId), { threadId }),
      undefined
    );

    renderer.unmount();
  });

  describe('selected space', () => {
    it.each(['navigateRoomThreadDirect', 'navigateRoomThread'] as const)(
      'keeps %s inside the selected space',
      (method) => {
        mocks.selectedSpace = '!space:example.org';
        mocks.roomToParents.set('!room:example.org', new Set(['!space:example.org']));
        const { getSnapshot, renderer } = renderHookHarness();

        act(() => {
          getSnapshot()[method]('!room:example.org', '$thread', '$reply');
        });

        expect(mocks.navigate.mock.calls[0]![0]).toBe(
          '/!space%3Aexample.org/!room%3Aexample.org/%24reply?threadId=%24thread'
        );
        renderer.unmount();
      }
    );

    it('keeps a nested-space thread inside the selected nested space', () => {
      mocks.selectedSpace = '!nested:example.org';
      mocks.roomToParents.set('!room:example.org', new Set(['!child:example.org']));
      mocks.roomToParents.set('!child:example.org', new Set(['!nested:example.org']));
      mocks.roomToParents.set('!nested:example.org', new Set(['!outer:example.org']));
      const { getSnapshot, renderer } = renderHookHarness();

      act(() => {
        getSnapshot().navigateRoomThreadDirect('!room:example.org', '$thread');
      });

      expect(mocks.navigate.mock.calls[0]![0]).toBe(
        '/!nested%3Aexample.org/!room%3Aexample.org?threadId=%24thread'
      );
      renderer.unmount();
    });

    it('keeps room and focused-event navigation inside the selected space', () => {
      mocks.selectedSpace = '!space:example.org';
      mocks.roomToParents.set('!room:example.org', new Set(['!space:example.org']));
      const { getSnapshot, renderer } = renderHookHarness();

      act(() => {
        getSnapshot().navigateRoom('!room:example.org', '$reply', { replace: true });
        getSnapshot().navigateRoomFocusEvent('!room:example.org', '$reply');
      });

      expect(mocks.navigate.mock.calls[0]).toEqual([
        '/!space%3Aexample.org/!room%3Aexample.org/%24reply',
        { replace: true },
      ]);
      expect(mocks.navigate.mock.calls[1]![0]).toBe(
        '/!space%3Aexample.org/!room%3Aexample.org/%24reply?focusEvent=1'
      );
      renderer.unmount();
    });
  });

  it('keeps a direct-room thread inside its selected space', () => {
    mocks.selectedSpace = '!space:example.org';
    mocks.roomToParents.set('!direct:example.org', new Set(['!space:example.org']));
    mocks.mDirects.add('!direct:example.org');
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoomThreadDirect('!direct:example.org', '$thread');
    });

    expect(mocks.navigate.mock.calls[0]![0]).toBe(
      '/!space%3Aexample.org/!direct%3Aexample.org?threadId=%24thread'
    );
    renderer.unmount();
  });

  // A space's room opens in its space when navigation comes from another page. The room the page
  // already shows keeps its address instead (the next block); this test used to run with the route
  // at that room's own Home address and expect the move to the space's address, which mounted the
  // room view again and closed a phone's keyboard when a thread opened.
  it("opens a space's room in its space from a page that shows another room", () => {
    const roomId = '!room:example.org';
    const spaceId = '!space:example.org';
    const threadId = '$thread';
    mocks.routeRoom = '!other:example.org';
    mocks.roomToParents.set(roomId, new Set([spaceId]));
    mocks.spaces.add(spaceId);
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoomThreadDirect(roomId, threadId);
    });

    expect(mocks.navigate).toHaveBeenCalledWith(
      withSearchParam(getSpaceRoomPath(spaceId, roomId), { threadId }),
      undefined
    );

    renderer.unmount();
  });

  describe('a room the account has not joined', () => {
    const roomId = '!room:example.org';
    const alias = '#room:example.org';
    const spaceId = '!space:example.org';

    it('goes by its canonical alias once joined', () => {
      mocks.canonicalAliases.set(roomId, alias);
      mocks.memberships.set(roomId, 'join');
      const { getSnapshot, renderer } = renderHookHarness();

      expect(getSnapshot().roomPath(roomId, '$event')).toBe(getHomeRoomPath(alias, '$event'));
      renderer.unmount();
    });

    it.each(['invite', 'leave', 'ban', 'knock'])(
      'keeps its room ID while the membership is %s: its alias may be stale',
      (membership) => {
        mocks.canonicalAliases.set(roomId, alias);
        mocks.memberships.set(roomId, membership);
        const { getSnapshot, renderer } = renderHookHarness();

        expect(getSnapshot().roomPath(roomId, '$event')).toBe(getHomeRoomPath(roomId, '$event'));
        renderer.unmount();
      }
    );

    it('stays in the selected space when it is one of its rooms', () => {
      mocks.selectedSpace = spaceId;
      mocks.spaces.add(spaceId);
      mocks.roomToParents.set(roomId, new Set([spaceId]));
      mocks.canonicalAliases.set(roomId, alias);
      mocks.memberships.set(roomId, 'invite');
      const { getSnapshot, renderer } = renderHookHarness();

      expect(getSnapshot().roomPath(roomId)).toBe(getSpaceRoomPath(spaceId, roomId));
      expect(getSnapshot().roomPath(roomId, '$event')).toBe(
        '/!space%3Aexample.org/!room%3Aexample.org/%24event'
      );
      renderer.unmount();
    });

    it('opens in its space from another section', () => {
      mocks.spaces.add(spaceId);
      mocks.roomToParents.set(roomId, new Set([spaceId]));
      mocks.memberships.set(roomId, 'leave');
      const { getSnapshot, renderer } = renderHookHarness();

      expect(getSnapshot().roomPath(roomId)).toBe(getSpaceRoomPath(spaceId, roomId));
      renderer.unmount();
    });

    it('stays in Direct Messages when it is a direct chat, an invite to one', () => {
      mocks.directSelected = true;
      mocks.mDirects.add(roomId);
      mocks.canonicalAliases.set(roomId, alias);
      mocks.memberships.set(roomId, 'invite');
      const { getSnapshot, renderer } = renderHookHarness();

      expect(getSnapshot().roomPath(roomId)).toBe(getDirectRoomPath(roomId));
      renderer.unmount();
    });
  });

  describe('a space above the room that the account is not in', () => {
    // The client keeps a space the account left, with the rooms it lists. Its own page is its
    // join page, so no room opens below it.
    const roomId = '!child:child.example';
    const leftSpace = '!parent:parent.example';
    const joinedSpace = '!crew:crew.example';
    const outerSpace = '!fleet:fleet.example';
    const hold = (spaceId: string, membership: string) => {
      mocks.spaces.add(spaceId);
      mocks.memberships.set(spaceId, membership);
    };

    it.each(['leave', 'invite', 'ban', 'knock'])(
      'opens a room on Home when the only space above it has the membership %s',
      (membership) => {
        hold(leftSpace, membership);
        mocks.roomToParents.set(roomId, new Set([leftSpace]));
        const { getSnapshot, renderer } = renderHookHarness();

        expect(getSnapshot().roomPath(roomId)).toBe(getHomeRoomPath(roomId));
        expect(getSnapshot().roomPath(roomId, '$evt')).toBe(getHomeRoomPath(roomId, '$evt'));
        renderer.unmount();
      }
    );

    it('opens a room in the joined space above it whose own parent the account left', () => {
      hold(joinedSpace, 'join');
      hold(leftSpace, 'leave');
      mocks.roomToParents.set(roomId, new Set([joinedSpace]));
      mocks.roomToParents.set(joinedSpace, new Set([leftSpace]));
      const { getSnapshot, renderer } = renderHookHarness();

      expect(getSnapshot().roomPath(roomId, '$evt')).toBe(
        getSpaceRoomPath(joinedSpace, roomId, '$evt')
      );
      renderer.unmount();
    });

    it('opens a room in the highest joined space below a space the account left', () => {
      hold(joinedSpace, 'join');
      hold(outerSpace, 'join');
      hold(leftSpace, 'leave');
      mocks.roomToParents.set(roomId, new Set([joinedSpace]));
      mocks.roomToParents.set(joinedSpace, new Set([outerSpace]));
      mocks.roomToParents.set(outerSpace, new Set([leftSpace]));
      const { getSnapshot, renderer } = renderHookHarness();

      expect(getSnapshot().roomPath(roomId)).toBe(getSpaceRoomPath(outerSpace, roomId));
      renderer.unmount();
    });

    it('prefers a joined space to a left one that also lists the room', () => {
      hold(leftSpace, 'leave');
      hold(joinedSpace, 'join');
      mocks.roomToParents.set(roomId, new Set([leftSpace, joinedSpace]));
      const { getSnapshot, renderer } = renderHookHarness();

      expect(getSnapshot().roomPath(roomId)).toBe(getSpaceRoomPath(joinedSpace, roomId));
      renderer.unmount();
    });

    it('prefers a parentless joined space to a joined subspace whose parent the account left', () => {
      hold(joinedSpace, 'join');
      hold(outerSpace, 'join');
      hold(leftSpace, 'leave');
      mocks.roomToParents.set(roomId, new Set([joinedSpace, outerSpace]));
      mocks.roomToParents.set(joinedSpace, new Set([leftSpace]));
      const { getSnapshot, renderer } = renderHookHarness();

      expect(getSnapshot().roomPath(roomId)).toBe(getSpaceRoomPath(outerSpace, roomId));
      renderer.unmount();
    });

    it('opens no other room below the left space whose join page the route shows', () => {
      hold(leftSpace, 'leave');
      mocks.selectedSpace = leftSpace;
      mocks.roomToParents.set(roomId, new Set([leftSpace]));
      const { getSnapshot, renderer } = renderHookHarness();

      expect(getSnapshot().roomPath(roomId)).toBe(getHomeRoomPath(roomId));
      renderer.unmount();
    });

    it('moves the room the route names below a left space to Home', () => {
      hold(leftSpace, 'leave');
      mocks.selectedSpace = leftSpace;
      mocks.routeRoom = roomId;
      mocks.roomToParents.set(roomId, new Set([leftSpace]));
      const { getSnapshot, renderer } = renderHookHarness();

      expect(getSnapshot().roomPath(roomId, '$evt')).toBe(getHomeRoomPath(roomId, '$evt'));
      renderer.unmount();
    });
  });

  describe('the room the route shows', () => {
    // A space's room open at its Home address, where a link to the room opens it. Another section
    // is another page, so the room keeps the address it was opened at: its thread, an event in it
    // or the room itself opens there, and the room view stays mounted.
    const roomId = '!room:example.org';
    const spaceId = '!space:example.org';
    const inSpace = () => {
      mocks.roomToParents.set(roomId, new Set([spaceId]));
      mocks.spaces.add(spaceId);
    };

    it.each(['navigateRoomThreadDirect', 'navigateRoomThread'] as const)(
      'keeps %s on Home',
      (method) => {
        inSpace();
        mocks.routeRoom = roomId;
        const { getSnapshot, renderer } = renderHookHarness();

        act(() => {
          getSnapshot()[method](roomId, '$thread', '$reply');
        });

        expect(mocks.navigate.mock.calls[0]![0]).toBe(
          withSearchParam(getHomeRoomPath(roomId, '$reply'), { threadId: '$thread' })
        );
        renderer.unmount();
      }
    );

    it('keeps room and focused-event navigation on Home', () => {
      inSpace();
      mocks.routeRoom = roomId;
      const { getSnapshot, renderer } = renderHookHarness();

      act(() => {
        getSnapshot().navigateRoom(roomId, '$reply');
        getSnapshot().navigateRoomFocusEvent(roomId, '$reply');
      });

      expect(mocks.navigate.mock.calls[0]![0]).toBe(getHomeRoomPath(roomId, '$reply'));
      expect(mocks.navigate.mock.calls[1]![0]).toBe(
        withSearchParam(getHomeRoomPath(roomId, '$reply'), { focusEvent: '1' })
      );
      renderer.unmount();
    });

    it('knows the room by an alias in the route', () => {
      inSpace();
      mocks.aliases.set('#room:example.org', roomId);
      mocks.routeRoom = '#room:example.org';
      const { getSnapshot, renderer } = renderHookHarness();

      act(() => {
        getSnapshot().navigateRoomThreadDirect(roomId, '$thread');
      });

      expect(mocks.navigate.mock.calls[0]![0]).toBe(
        withSearchParam(getHomeRoomPath(roomId), { threadId: '$thread' })
      );
      renderer.unmount();
    });

    it('keeps a room shown in Activity there', () => {
      inSpace();
      mocks.routeRoom = roomId;
      mocks.activitySelected = true;
      const { getSnapshot, renderer } = renderHookHarness();

      act(() => {
        getSnapshot().navigateRoomThreadDirect(roomId, '$thread');
        getSnapshot().navigateRoomFocusEvent(roomId, '$reply');
      });

      expect(mocks.navigate.mock.calls[0]![0]).toBe(
        withSearchParam(getActivityRoomPath(roomId), { threadId: '$thread' })
      );
      expect(mocks.navigate.mock.calls[1]![0]).toBe(
        withSearchParam(getActivityRoomPath(roomId, '$reply'), { focusEvent: '1' })
      );
      renderer.unmount();
    });

    it('keeps a room shown in Threads by its alias there', () => {
      inSpace();
      mocks.aliases.set('#room:example.org', roomId);
      mocks.routeRoom = '#room:example.org';
      mocks.threadsSelected = true;
      const { getSnapshot, renderer } = renderHookHarness();

      act(() => {
        getSnapshot().navigateRoomThreadDirect(roomId, '$thread');
      });

      expect(mocks.navigate.mock.calls[0]![0]).toBe(
        withSearchParam(getThreadsRoomPath(roomId), { threadId: '$thread' })
      );
      renderer.unmount();
    });

    it('opens another room from Activity in its own section', () => {
      mocks.routeRoom = '!other:example.org';
      mocks.activitySelected = true;
      const { getSnapshot, renderer } = renderHookHarness();

      act(() => {
        getSnapshot().navigateRoomThreadDirect(roomId, '$thread');
      });

      expect(mocks.navigate.mock.calls[0]![0]).toBe(
        withSearchParam(getHomeRoomPath(roomId), { threadId: '$thread' })
      );
      renderer.unmount();
    });

    it('keeps a room shown on Direct there', () => {
      inSpace();
      mocks.routeRoom = roomId;
      mocks.directSelected = true;
      const { getSnapshot, renderer } = renderHookHarness();

      act(() => {
        getSnapshot().navigateRoomThreadDirect(roomId, '$thread');
      });

      expect(mocks.navigate.mock.calls[0]![0]).toBe(
        withSearchParam(getDirectRoomPath(roomId), { threadId: '$thread' })
      );
      renderer.unmount();
    });

    it('keeps a room shown in a space that does not hold it in that space', () => {
      inSpace();
      mocks.routeRoom = roomId;
      mocks.selectedSpace = '!elsewhere:example.org';
      const { getSnapshot, renderer } = renderHookHarness();

      act(() => {
        getSnapshot().navigateRoomThreadDirect(roomId, '$thread');
      });

      expect(mocks.navigate.mock.calls[0]![0]).toBe(
        withSearchParam(getSpaceRoomPath('!elsewhere:example.org', roomId), { threadId: '$thread' })
      );
      renderer.unmount();
    });
  });

  it('opens a sub-room of a room outside spaces on Home', () => {
    mocks.roomToParents.set('!sub:example.org', new Set(['!room:example.org']));
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoom('!sub:example.org');
    });

    expect(mocks.navigate).toHaveBeenCalledWith(getHomeRoomPath('!sub:example.org'), undefined);
    renderer.unmount();
  });

  it("opens a sub-room of a space's room in that space", () => {
    mocks.roomToParents.set('!sub:example.org', new Set(['!room:example.org']));
    mocks.roomToParents.set('!room:example.org', new Set(['!space:example.org']));
    mocks.spaces.add('!space:example.org');
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoom('!sub:example.org');
    });

    expect(mocks.navigate).toHaveBeenCalledWith(
      getSpaceRoomPath('!space:example.org', '!sub:example.org'),
      undefined
    );
    renderer.unmount();
  });

  it('keeps direct rooms on the Direct route', () => {
    const roomId = '!direct:example.org';
    const spaceId = '!space:example.org';
    const threadId = '$thread';
    mocks.roomToParents.set(roomId, new Set([spaceId]));
    mocks.mDirects.add(roomId);
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoomThreadDirect(roomId, threadId);
    });

    expect(mocks.navigate).toHaveBeenCalledWith(
      withSearchParam(getDirectRoomPath(roomId), { threadId }),
      undefined
    );

    renderer.unmount();
  });

  it('still marks thread-to-thread navigation for history back', () => {
    mocks.location.search = '?threadId=$threadA';
    const roomId = '!room:example.org';
    const threadId = '$threadB';
    const eventId = '$reply';
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoomThread(roomId, threadId, eventId);
    });

    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith(
      withSearchParam(getHomeRoomPath(roomId, eventId), { threadId }),
      {
        state: {
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: '/home/!room:example.org?threadId=$threadA',
            roomId,
            threadId,
            useHistoryBack: true,
          },
        },
      }
    );

    renderer.unmount();
  });

  it('marks native iOS thread exits with the exact previous path instead of history back', () => {
    mocks.isNativeIOS.mockReturnValue(true);
    const roomId = '!room:example.org';
    const threadId = '$thread';
    const eventId = '$reply';
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoomThread(roomId, threadId, eventId);
    });

    expect(mocks.navigate).toHaveBeenCalledWith(
      withSearchParam(getHomeRoomPath(roomId, eventId), { threadId }),
      {
        state: {
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: '/home/!room:example.org',
            roomId,
            threadId,
            useHistoryBack: false,
          },
        },
      }
    );

    renderer.unmount();
  });

  it('navigates to a focused room event without reopening the thread', () => {
    const roomId = '!room:example.org';
    const eventId = '$thread';
    const opts: NavigateOptions = { replace: true };
    const { getSnapshot, renderer } = renderHookHarness();

    act(() => {
      getSnapshot().navigateRoomFocusEvent(roomId, eventId, opts);
    });

    expect(mocks.navigate).toHaveBeenCalledWith(
      withSearchParam(getHomeRoomPath(roomId, eventId), { focusEvent: '1' }),
      opts
    );

    renderer.unmount();
  });
});
