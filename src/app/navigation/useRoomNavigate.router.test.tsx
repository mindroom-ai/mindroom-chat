// @vitest-environment jsdom
import { Capacitor } from '@capacitor/core';
import { createStore, Provider } from 'jotai';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient, Room, type MatrixClient } from 'matrix-js-sdk';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import * as sessions from '../matrix/session/sessions';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { BrowserRouter, HashRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useOpenPin } from '../messages/pins/useOpenPin';
import {
  getPreviousThreads,
  getRoutedPendingThreadOrigin,
  getRoomThreadExitTargetFromHistoryState,
} from '../routes/roomNavigateState';
import { useHistoryStackRecorder } from '../routes/historyStack';
import {
  getHomeRoomPath,
  getSpaceRoomPath,
  getSpaceThreadsPath,
  withSearchParam,
} from '../routes/pathUtils';
import { HOME_ROOM_PATH } from '../routes/paths';
import { useRoomEventRouteOpenController } from '../timeline/roomEventOpenController';
import { resolvePreviousThread } from './threadNavigation';
import { useRoomNavigate } from './useRoomNavigate';
import { useRoomRouteParams } from './useRoomRouteParams';

const ROOM = '!lobby:example.org';
const THREAD = '$root:example.org';
const REPLY = '$pinned:example.org';
// A client that knows no room by an alias, so paths name rooms by their ID.
const client = { getRoom: () => null } as unknown as MatrixClient;
const openRoomEventRoute = vi.fn(async () => false);

afterEach(cleanup);

/**
 * Goes to a plugin's page, opens the thread from there, and leaves it for the address it recorded
 * as the page it was opened from, which a thread's Back reads after a reload.
 */
function Thread({ promotionRoomId = ROOM }: { promotionRoomId?: string }) {
  // As in the app, whose signed-in pages all sit inside the recorder.
  useHistoryStackRecorder(undefined);
  const { pathname, search } = useLocation();
  const { eventId } = useRoomRouteParams();
  useRoomEventRouteOpenController({
    effectiveViewMode: 'threaded',
    eventId,
    openRoomEventRoute,
    roomId: ROOM,
    roomOverviewOrderActive: false,
    threadId: new URLSearchParams(search).get('threadId') ?? undefined,
  });
  const { navigatePath, navigateRoomThread } = useRoomNavigate();
  const openPin = useOpenPin(ROOM);
  const back = () => {
    const exitPath = getRoomThreadExitTargetFromHistoryState(window.history.state)?.exitPath;
    if (exitPath) navigatePath(exitPath, { replace: true });
  };
  return (
    <>
      <button type="button" onClick={() => navigatePath('/p/example/#notes')}>
        Plugin
      </button>
      <button type="button" onClick={() => navigateRoomThread(ROOM, THREAD)}>
        Open
      </button>
      <button
        type="button"
        onClick={() =>
          navigateRoomThread(ROOM, THREAD, undefined, {
            returnToOrigin: true,
            overviewCard: 'opening-card',
          })
        }
      >
        Open from overview
      </button>
      <button type="button" onClick={() => openPin(REPLY, THREAD)}>
        Open pinned reply
      </button>
      <button
        type="button"
        onClick={() =>
          navigateRoomThread(promotionRoomId, '$kept', undefined, {
            replace: true,
            preserveOverviewOrigin: true,
            preserveRoomOrigin: true,
            promoteKeptThread: true,
          })
        }
      >
        Promote kept thread
      </button>
      <button type="button" onClick={back}>
        Back
      </button>
      <output>{`${pathname}${search}`}</output>
    </>
  );
}

/** Search results: one opens its thread once its event is fetched, when the page may be gone. */
let openFetchedResult = () => {};
function Search() {
  const { navigateRoomThread } = useRoomNavigate();
  openFetchedResult = () => navigateRoomThread(ROOM, THREAD);
  return null;
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const address = () => screen.getByRole('status').textContent;
const THREAD_ADDRESS = '/home/!lobby%3Aexample.org?threadId=%24root%3Aexample.org';

const openAndLeaveThread = () => {
  click('Plugin');
  click('Open');
  expect(address()).toBe(THREAD_ADDRESS);
  click('Back');
  return address();
};

describe("a thread's recorded return address", () => {
  it("records the page the thread was opened from under the browser router's base path", () => {
    window.history.replaceState(null, '', '/chat/home/');
    render(
      <MatrixClientProvider value={client}>
        <BrowserRouter basename="/chat">
          <Thread />
        </BrowserRouter>
      </MatrixClientProvider>
    );
    expect(openAndLeaveThread()).toBe('/p/example/');
    expect(`${window.location.pathname}${window.location.hash}`).toBe('/chat/p/example/#notes');
  });

  it('records the page the thread was opened from with the hash router', () => {
    window.history.replaceState(null, '', '/#/home/');
    render(
      <MatrixClientProvider value={client}>
        <HashRouter>
          <Thread />
        </HashRouter>
      </MatrixClientProvider>
    );
    expect(openAndLeaveThread()).toBe('/p/example/');
    expect(window.location.hash).toBe('#/p/example/#notes');
  });

  it('records the page on screen when the page that asked for the thread is gone', () => {
    window.history.replaceState(null, '', '/home/search/');
    render(
      <MatrixClientProvider value={client}>
        <BrowserRouter>
          <Routes>
            <Route path="/home/search/" element={<Search />} />
            <Route path="*" element={null} />
          </Routes>
          <Thread />
        </BrowserRouter>
      </MatrixClientProvider>
    );
    click('Plugin');
    act(() => openFetchedResult());
    expect(address()).toBe(THREAD_ADDRESS);
    click('Back');
    expect(address()).toBe('/p/example/');
  });

  it.each(['/threads/?search=sample', '/!space%3Aexample.org/threads/?needsYouOutside=1'])(
    'keeps %s as Back for a pinned reply but not for an explicit thread open',
    (overview) => {
      // This fixture starts a new history, not a POP to an earlier test's default entry.
      window.history.replaceState({ key: overview, idx: 0 }, '', overview);
      render(
        <MatrixClientProvider value={client}>
          <BrowserRouter>
            <Routes>
              <Route path={HOME_ROOM_PATH} element={<Thread />} />
              <Route path="*" element={<Thread />} />
            </Routes>
          </BrowserRouter>
        </MatrixClientProvider>
      );
      const target = () => getRoomThreadExitTargetFromHistoryState(window.history.state);
      click('Open from overview');
      const opening = target();
      expect(opening).toMatchObject({
        exitPath: overview,
        overviewCard: 'opening-card',
        overviewHistoryIndex: 0,
        returnToOrigin: true,
      });

      openRoomEventRoute.mockClear();
      click('Open pinned reply');
      const replyAddress = withSearchParam(getHomeRoomPath(ROOM, REPLY), { threadId: THREAD });
      expect(address()).toBe(replyAddress);
      expect(target()).toEqual(opening);
      expect(window.history.state).toMatchObject({ idx: 2 });
      expect(openRoomEventRoute).toHaveBeenCalledExactlyOnceWith(
        REPLY,
        expect.any(Function),
        false
      );

      click('Open pinned reply');
      expect(address()).toBe(replyAddress);
      expect(target()).toEqual(opening);
      expect(window.history.state).toMatchObject({ idx: 2 });
      expect(openRoomEventRoute).toHaveBeenCalledTimes(2);

      click('Open');
      expect(target()).toMatchObject({ exitPath: replyAddress });
      click('Open pinned reply');
      expect(target()?.returnToOrigin).toBeUndefined();
    }
  );

  it('replaces the main thread on promotion without losing Back to Needs you outside', () => {
    const overview = '/!space%3Aexample.org/threads/?needsYouOutside=1&search=paper';
    window.history.replaceState({ key: 'outside-overview', idx: 0 }, '', overview);
    render(
      <MatrixClientProvider value={client}>
        <BrowserRouter>
          <Thread />
        </BrowserRouter>
      </MatrixClientProvider>
    );
    click('Open from overview');
    click('Promote kept thread');
    expect(address()).toBe(withSearchParam(getHomeRoomPath(ROOM), { threadId: '$kept' }));
    expect(window.history.state).toMatchObject({ idx: 1 });
    expect(getRoomThreadExitTargetFromHistoryState(window.history.state)).toMatchObject({
      threadId: '$kept',
      exitPath: overview,
      overviewCard: 'opening-card',
      overviewHistoryIndex: 0,
      returnToOrigin: true,
    });
    click('Back');
    expect(address()).toBe(overview);
  });

  it('replaces the main thread on cross-Space promotion and returns to the filtered source list', () => {
    const sourceSpace = '!source:example.org';
    const keptSpace = '!kept-space:example.org';
    const overview = `${getSpaceThreadsPath(sourceSpace)}?search=paper&needsYou=1`;
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
    for (const id of [sourceSpace, keptSpace, ROOM, OTHER_ROOM]) {
      const room = new Room(id, mx, '@reader:example.org');
      vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
      vi.spyOn(room, 'isSpaceRoom').mockReturnValue(id === sourceSpace || id === keptSpace);
      mx.store.storeRoom(room);
    }
    const store = createStore();
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map([
        [ROOM, new Set([sourceSpace])],
        [OTHER_ROOM, new Set([keptSpace])],
      ]),
    });
    window.history.replaceState({ key: 'cross-space-overview', idx: 0 }, '', overview);
    render(
      <Provider store={store}>
        <MatrixClientProvider value={mx}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <BrowserRouter>
              <Thread promotionRoomId={OTHER_ROOM} />
            </BrowserRouter>
          </ScreenSizeProvider>
        </MatrixClientProvider>
      </Provider>
    );
    click('Open from overview');
    expect(address()).toBe(
      withSearchParam(getSpaceRoomPath(sourceSpace, ROOM), { threadId: THREAD })
    );
    click('Promote kept thread');
    expect(address()).toBe(
      withSearchParam(getSpaceRoomPath(keptSpace, OTHER_ROOM), { threadId: '$kept' })
    );
    expect(window.history.state).toMatchObject({ idx: 1 });
    expect(getRoomThreadExitTargetFromHistoryState(window.history.state)).toMatchObject({
      roomId: OTHER_ROOM,
      threadId: '$kept',
      exitPath: overview,
      overviewCard: 'opening-card',
      overviewHistoryIndex: 0,
      returnToOrigin: true,
    });
    click('Back');
    expect(address()).toBe(overview);
  });
});

const OTHER_ROOM = '!studio:example.org';
const OTHER_THREAD = '$ceramics';
const EDIT = '$edit:example.org';
const THIRD_THREAD = '$paper';
const ACCOUNT = 'sample-session';
const internalLink = { preserveOverviewOrigin: true };
const resolveEventRoute = { replace: true, resolvingRoomEventRoute: true };

function ThreadHops({ mx }: { mx: MatrixClient }) {
  useHistoryStackRecorder(ACCOUNT);
  const location = useLocation();
  const threadId = new URLSearchParams(location.search).get('threadId');
  const { navigatePath, navigateRoom, navigateRoomThread } = useRoomNavigate();
  const openPin = useOpenPin(OTHER_ROOM);
  const swipe = () => {
    const frame =
      threadId &&
      resolvePreviousThread(
        mx,
        location.state,
        threadId === THREAD ? ROOM : OTHER_ROOM,
        threadId,
        ACCOUNT
      );
    if (frame) navigatePath(frame.path, { replace: true, state: frame.state });
  };
  const actions = {
    'Open A': () =>
      navigateRoomThread(
        ROOM,
        THREAD,
        undefined,
        location.pathname === '/threads/'
          ? { returnToOrigin: true, overviewCard: 'first-card' }
          : undefined
      ),
    'Open B fresh': () => navigateRoomThread(OTHER_ROOM, OTHER_THREAD),
    'Pin B reply': () => openPin(REPLY, OTHER_THREAD),
    'Pin C reply': () => openPin(REPLY, THIRD_THREAD),
    'Link within B': () => navigateRoomThread(OTHER_ROOM, OTHER_THREAD, REPLY, internalLink),
    'Replace with C': () =>
      navigateRoomThread(OTHER_ROOM, THIRD_THREAD, undefined, { replace: true }),
    'Open B ID in A room': () => navigateRoomThread(ROOM, OTHER_THREAD, REPLY, { replace: true }),
    'Resolve B with A ID': () => navigateRoomThread(OTHER_ROOM, THREAD, REPLY, resolveEventRoute),
    'Link to B': () => navigateRoomThread(OTHER_ROOM, OTHER_THREAD, undefined, internalLink),
    'Link to room message': () => navigateRoom(OTHER_ROOM, '$plain-message', internalLink),
    'Link to B root by event': () => navigateRoom(OTHER_ROOM, OTHER_THREAD, internalLink),
    'Link to B reply': () => navigateRoom(OTHER_ROOM, REPLY, internalLink),
    'Link to B edit': () => navigateRoom(OTHER_ROOM, EDIT, internalLink),
    'Resolve B root': () =>
      navigateRoomThread(OTHER_ROOM, OTHER_THREAD, undefined, resolveEventRoute),
    'Jump to B reply from room': () =>
      navigateRoomThread(OTHER_ROOM, OTHER_THREAD, REPLY, { replace: true }),
    'Resolve B reply': () =>
      navigateRoomThread(OTHER_ROOM, OTHER_THREAD, REPLY, {
        ...resolveEventRoute,
        ...(getRoutedPendingThreadOrigin(location) && internalLink),
      }),
    Latest: () => navigateRoomThread(OTHER_ROOM, OTHER_THREAD, undefined, { replace: true }),
    'Link within A': () => navigateRoomThread(ROOM, THREAD, REPLY, internalLink),
    'Link to A': () => navigateRoomThread(ROOM, THREAD, undefined, internalLink),
    'Link to C': () => navigateRoomThread(OTHER_ROOM, THIRD_THREAD, undefined, internalLink),
    'Link to A reply': () => navigateRoom(ROOM, REPLY, internalLink),
    'Resolve A reply': () => navigateRoomThread(ROOM, THREAD, REPLY, resolveEventRoute),
    Swipe: swipe,
    Back: () => {
      const target = getRoomThreadExitTargetFromHistoryState(window.history.state);
      if (target?.exitPath) navigatePath(target.exitPath, { replace: true });
    },
  };
  return (
    <>
      {Object.entries(actions).map(([label, action]) => (
        <button key={label} type="button" onClick={action}>
          {label}
        </button>
      ))}
      <output>{threadId ?? 'room'}</output>
    </>
  );
}

const openHops = (
  platform: string,
  size = ScreenSize.Mobile,
  startPath = getHomeRoomPath(ROOM),
  otherRoomAlias?: string
) => {
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(platform !== 'web');
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
  const baseUrl = 'https://example.org';
  const userId = '@reader:example.org';
  vi.spyOn(sessions, 'getActiveSession').mockReturnValue({
    sessionId: ACCOUNT,
    baseUrl,
    userId,
    accessToken: '',
    deviceId: 'sample',
    lastUsedAt: 0,
  });
  const mx = createClient({ baseUrl, userId });
  const rooms = [ROOM, OTHER_ROOM].map((id) => new Room(id, mx, userId));
  rooms.forEach((room) => vi.spyOn(room, 'getMyMembership').mockReturnValue('join'));
  vi.spyOn(mx, 'getRoom').mockImplementation(
    (id) => rooms.find((room) => room.roomId === id) ?? null
  );
  vi.spyOn(mx, 'getRooms').mockReturnValue(rooms);
  if (otherRoomAlias) vi.spyOn(rooms[1]!, 'getCanonicalAlias').mockReturnValue(otherRoomAlias);
  window.history.replaceState({ idx: 0, key: `${platform}-${size}-${startPath}` }, '', startPath);
  render(
    <MatrixClientProvider value={mx}>
      <ScreenSizeProvider value={size}>
        <BrowserRouter>
          <ThreadHops mx={mx} />
        </BrowserRouter>
      </ScreenSizeProvider>
    </MatrixClientProvider>
  );
  click('Open A');
  return () => getPreviousThreads((window.history.state as { usr?: unknown }).usr);
};

describe('native iOS thread link history', () => {
  afterEach(() => vi.restoreAllMocks());

  it('carries room-origin links through event resolution, skips same-thread links and unwinds A, B, A', () => {
    const previous = openHops('ios');
    click('Link to B reply');
    expect(address()).toBe('room');
    expect(previous()).toMatchObject([{ path: THREAD_ADDRESS }]);
    click('Resolve B reply');
    click('Latest');
    expect(previous()).toMatchObject([{ threadId: THREAD }]);
    click('Link within B');
    expect(previous()).toMatchObject([{ threadId: THREAD }]);
    click('Link to B reply');
    click('Resolve B reply');
    expect(previous()).toMatchObject([{ threadId: THREAD }]);
    click('Link to A');
    expect(address()).toBe(THREAD);
    click('Swipe');
    expect(address()).toBe(OTHER_THREAD);
    expect(location.pathname).toBe(getHomeRoomPath(OTHER_ROOM));
    click('Swipe');
    expect(address()).toBe(THREAD);
    expect(previous()).toEqual([]);
    expect(getRoomThreadExitTargetFromHistoryState(window.history.state)?.exitPath).toBe(
      getHomeRoomPath(ROOM)
    );
    click('Link to B root by event');
    click('Resolve B root');
    expect(previous()[0]?.threadId).toBe(THREAD);
    click('Open B fresh');
    expect(previous()).toEqual([]);
  });

  it.each([
    { origin: 'A', alreadyInB: false, alias: undefined },
    { origin: 'B', alreadyInB: true, alias: undefined },
    { origin: 'A via a room alias', alreadyInB: false, alias: '#studio:example.org' },
  ])('keeps the swipe chain for an edit link from $origin', ({ alreadyInB, alias }) => {
    const previous = openHops('ios', ScreenSize.Mobile, undefined, alias);
    if (alreadyInB) click('Link to B');
    click('Link to B edit');
    expect(location.pathname).toBe(getHomeRoomPath(alias ?? OTHER_ROOM, EDIT));
    click('Resolve B reply');
    expect(location.pathname).toBe(getHomeRoomPath(alias ?? OTHER_ROOM, REPLY));
    expect(previous()).toMatchObject([{ threadId: THREAD }]);
    click('Swipe');
    expect(address()).toBe(THREAD);
  });

  it.each([
    ['Link to B', 'Replace with C'],
    ['Link to B', 'Pin C reply'],
    ['Link to B', 'Open B ID in A room'],
    ['Link to B reply', 'Open B ID in A room'],
    ['Link to B reply', 'Open B fresh'],
    ['Link to room message', 'Jump to B reply from room'],
  ])('does not carry a link visit through %s then %s', (link, open) => {
    const previous = openHops('ios');
    click(link);
    click(open);
    expect(previous()).toEqual([]);
  });

  it('can swipe back after the first pin jump within a linked thread', () => {
    const previous = openHops('ios', ScreenSize.Mobile, '/threads/');
    click('Link to B');
    const index = window.history.state.idx;
    click('Pin B reply');
    expect(window.history.state).toMatchObject({ idx: index + 1 });
    expect(location.pathname).toBe(getHomeRoomPath(OTHER_ROOM, REPLY));
    expect(previous()).toMatchObject([{ threadId: THREAD }]);
    click('Swipe');
    expect(address()).toBe(THREAD);
    click('Link to B');
    click('Pin B reply');
    click('Open B fresh');
    expect(previous()).toEqual([]);
  });

  it('does not collapse a reply link into its source when only the ID matches', () => {
    const previous = openHops('ios');
    click('Link to B reply');
    click('Resolve B with A ID');
    expect(previous()).toMatchObject([{ roomId: ROOM, threadId: THREAD }]);
  });

  it('does not restore a late self-link exit from another account', () => {
    openHops('ios');
    click('Link to A reply');
    vi.mocked(sessions.getActiveSession).mockReturnValue({
      ...sessions.getActiveSession()!,
      sessionId: 'other-account',
    });
    click('Resolve A reply');
    expect(getRoomThreadExitTargetFromHistoryState(window.history.state)).toBeUndefined();
  });

  it('keeps the original room exit after a late self-link on a swipe-restored thread', () => {
    const origin = `${getHomeRoomPath(ROOM)}?search=paper`;
    const previous = openHops('ios', ScreenSize.Mobile, origin);
    click('Link to B');
    click('Link to C');
    expect(window.history.state).toMatchObject({ idx: 3 });
    click('Swipe');
    expect(address()).toBe(OTHER_THREAD);
    click('Swipe');
    expect(address()).toBe(THREAD);
    click('Link within A');
    expect(getRoomThreadExitTargetFromHistoryState(window.history.state)).toMatchObject({
      exitPath: origin,
      useRecordedExit: true,
    });
    click('Link to A reply');
    expect(address()).toBe('room');
    expect(previous()[0]?.threadId).toBe(THREAD);
    click('Resolve A reply');
    expect(address()).toBe(THREAD);
    expect(previous()).toEqual([]);
    expect(getRoomThreadExitTargetFromHistoryState(window.history.state)).toMatchObject({
      exitPath: origin,
      useRecordedExit: true,
    });
    click('Back');
    expect(location.pathname + location.search).toBe(origin);
  });

  it('keeps the overview exit on link resolution and swipe, but does not mark a link reopen as a return', () => {
    const overview = '/threads/?filter=sample';
    openHops('ios', ScreenSize.Mobile, overview);
    click('Link to B reply');
    click('Resolve B reply');
    const expectOverviewExit = (isReturn?: true) => {
      const target = getRoomThreadExitTargetFromHistoryState(window.history.state);
      expect(target).toMatchObject({
        exitPath: overview,
        overviewCard: 'first-card',
        returnToOrigin: true,
      });
      expect(target?.useRecordedExit).toBe(isReturn);
    };
    expectOverviewExit();
    click('Swipe');
    expect(address()).toBe(THREAD);
    expectOverviewExit(true);
    click('Link to B');
    expect(address()).toBe(OTHER_THREAD);
    expectOverviewExit();
  });

  it.each([
    ['android', ScreenSize.Mobile],
    ['web', ScreenSize.Mobile],
    ['ios', ScreenSize.Tablet],
  ])('records nothing on %s (%s)', (platform, size) => {
    const previous = openHops(platform, size);
    click('Link to B reply');
    expect(previous()).toEqual([]);
    click('Resolve B reply');
    click('Link to A');
    expect(previous()).toEqual([]);
  });
});
