// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { BrowserRouter, HashRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useOpenPin } from '../messages/pins/useOpenPin';
import { getRoomThreadExitTargetFromHistoryState } from '../routes/roomNavigateState';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { getHomeRoomPath, withSearchParam } from '../routes/pathUtils';
import { HOME_ROOM_PATH } from '../routes/paths';
import { useRoomEventRouteOpenController } from '../timeline/roomEventOpenController';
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
function Thread() {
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
          navigateRoomThread(ROOM, '$kept', undefined, {
            replace: true,
            preserveOverviewOrigin: true,
            preserveRoomOrigin: true,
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
});
