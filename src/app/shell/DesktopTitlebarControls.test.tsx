// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { HTTPError, SyncState, type MatrixClient, type Room } from 'matrix-js-sdk';
import { useContext } from 'react';
import { BrowserRouter, Link, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandPaletteOpenAtom } from '../command-palette/commandPaletteState';
import { makeRecentThreadsAtom } from '../event-store/threads/recentThreads';
import { archivedRoomsAtom } from '../matrix/state/archivedRooms';
import { allRoomsAtom } from '../matrix/state/roomList';
import { ClientStartupProvider } from '../matrix/ClientStartupContext';
import { RoomRouteVisitContext } from '../navigation/roomAliasVisit';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { putSession } from '../matrix/session/sessions';
import type { DesktopBridge } from '../lib/desktopBridge';
import { getOutsideNeedsYouPath } from '../routes/pathSearchParam';
import {
  getHomeRoomPath,
  getSpaceLobbyPath,
  getSpacePath,
  getSpaceThreadsPath,
} from '../routes/pathUtils';
import { DesktopPageNavContext, type DesktopPageNav } from '../sidebar/desktopPageNavState';
import { InRoomEventRouteContext } from '../timeline/inRoomEventRoute';
import { ClientLayout } from './ClientLayout';
import { DesktopTitlebarControls } from './DesktopTitlebarControls';

vi.unmock('../ui/glass/GlassPrimitives');
vi.mock('../plugins/registry', () => ({
  registeredPlugins: [
    {
      id: 'example',
      pages: [{ path: 'window', Component: () => null, fillsWindow: true }],
    },
  ],
}));

vi.mock('../matrix/hooks/useStateEvent', () => ({ useStateEvent: () => undefined }));
vi.mock('../matrix/hooks/useRoomMeta', () => ({ useRoomName: (room: Room) => room.name }));
vi.mock('../ui/useAnchoredCard', () => ({
  useLiveAnchor: (opener: unknown) => (opener ? new DOMRect(178, 5, 26, 26) : undefined),
}));
vi.mock('../event-store/threads/recentThreadViewModel', () => ({
  useRecentThreadViewModel: (
    room: Room,
    threadId: string,
    _openedAt: number,
    summary?: string
  ) => ({
    summaryText: summary ?? 'Encrypted thread',
    roomName: room.name,
    id: { threadRootId: threadId },
  }),
}));

const USER = '@titlebar:example.org';
const ROOM = '!room:example.org';
const PEOPLE = '!people:example.org';
const SPACE = '!space:example.org';
const rooms = new Map(
  [
    [ROOM, 'Sample room'],
    [PEOPLE, 'Sample people'],
    [SPACE, 'Sample space'],
  ].map(([roomId, name]) => [
    roomId,
    {
      roomId,
      name,
      getMyMembership: () => 'join',
      isSpaceRoom: () => roomId === SPACE,
      hasEncryptionStateEvent: () => false,
      getCanonicalAlias: () => null,
      getThread: () => undefined,
      findEventById: (id: string) =>
        roomId === PEOPLE && id === '$reply' ? { threadRootId: '$sample' } : undefined,
    },
  ])
);
const mx = {
  getSafeUserId: () => USER,
  getHomeserverUrl: () => 'https://example.org',
  getRoom: (id: string) => rooms.get(id) ?? null,
} as unknown as MatrixClient;

const COLLAPSE = 'Collapse navigation panel';
const EXPAND = 'Expand navigation panel';
const CONTROLS = '[data-titlebar-controls]';

const setCustomTitlebar = (customTitlebar: boolean) =>
  vi.stubGlobal('mindroomDesktop', { customTitlebar } satisfies Partial<DesktopBridge>);

const roomMessage = `/home/${PEOPLE}/$message`;

function SettleRoomMessage() {
  const publish = useContext(InRoomEventRouteContext);
  return useLocation().pathname === roomMessage ? (
    <button type="button" onClick={() => publish?.({ roomId: PEOPLE, eventId: '$message' })}>
      Resolve room message
    </button>
  ) : null;
}

const frame = (pageNav: Partial<DesktopPageNav> = {}, next = '/next', store = createStore()) => (
  <Provider store={store}>
    <MatrixClientProvider value={mx}>
      <BrowserRouter>
        <DestinationTestProvider>
          <DesktopPageNavContext
            value={{
              canCollapse: true,
              collapsed: false,
              setCollapsed: () => undefined,
              opening: false,
              opened: () => undefined,
              ...pageNav,
            }}
          >
            <DesktopTitlebarControls>
              <Link to={next}>Next page</Link>
              <Link to={`/home/${ROOM}`}>Room</Link>
              <Link to={`/direct/${PEOPLE}?threadId=$sample`}>Thread</Link>
              <Link to={`/direct/${PEOPLE}?threadId=$sample&forkAt=$point`}>Same-room fork</Link>
              <Link to={`/direct/${PEOPLE}?threadId=$sample&forkAt=$point&forkRoom=`}>
                Invalid fork
              </Link>
              <Link to={getSpaceThreadsPath(SPACE)}>Space threads</Link>
              <Link to={getSpaceLobbyPath(SPACE)}>Space overview</Link>
              <Link to={getSpacePath(SPACE)}>Open Space</Link>
              <Link to={getOutsideNeedsYouPath(SPACE)}>Open elsewhere</Link>
              <Link to="/threads/">Global threads</Link>
              <Link to={roomMessage}>Room message</Link>
              <SettleRoomMessage />
              <Link to={`/direct/${PEOPLE}?forkRoom=${ROOM}&forkThread=$sample&forkAt=$point`}>
                Cross-room fork
              </Link>
              <Link to={`/home/${ROOM}`} replace>
                Cancel fork
              </Link>
            </DesktopTitlebarControls>
          </DesktopPageNavContext>
        </DestinationTestProvider>
      </BrowserRouter>
    </MatrixClientProvider>
  </Provider>
);

const go = (name: string) => fireEvent.click(screen.getByRole('link', { name }));
const historyButton = () => screen.getByRole('button', { name: 'Recently opened' });
const openRecents = () => {
  fireEvent.click(historyButton());
  return within(screen.getByRole('menu', { name: 'Recently opened' }));
};

const renderHistory = (rooms = [ROOM, PEOPLE, SPACE]) => {
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms });
  render(frame({}, '/next', store));
  return store;
};

describe('DesktopTitlebarControls', () => {
  beforeEach(() => {
    setCustomTitlebar(true);
    vi.stubGlobal('navigation', undefined);
    window.history.replaceState({ idx: 0 }, '', '/');
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders nothing without a custom titlebar', () => {
    setCustomTitlebar(false);
    const { container } = render(<DesktopTitlebarControls />);
    expect(container.childElementCount).toBe(0);
  });

  it('marks the mounted strip for the fullscreen inset and renders three directional icons', () => {
    const { container, unmount } = render(frame());
    expect(container.querySelector(CONTROLS)?.querySelectorAll('button')).toHaveLength(5);
    for (const name of [COLLAPSE, 'Back', 'Forward']) {
      const icon = screen.getByRole('button', { name }).querySelector('svg[data-directional]');
      expect(icon).not.toBeNull();
    }
    unmount();
    expect(container.querySelector(CONTROLS)).toBeNull();
  });

  it('toggles the sidebar, labels each state, and hides the toggle on narrow windows', () => {
    const setCollapsed = vi.fn();
    const { rerender } = render(frame({ setCollapsed }));
    const collapse = screen.getByRole('button', { name: COLLAPSE });
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    expect(collapse.hasAttribute('aria-keyshortcuts')).toBe(true);
    fireEvent.click(collapse);
    expect(setCollapsed).toHaveBeenLastCalledWith(true);

    rerender(frame({ collapsed: true, setCollapsed }));
    const expand = screen.getByRole('button', { name: EXPAND });
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(expand);
    expect(setCollapsed).toHaveBeenLastCalledWith(false);

    rerender(frame({ canCollapse: false }));
    expect(screen.queryByRole('button', { name: /navigation panel/i })).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(4);
  });

  it('keeps the centered actions on full-window plugin pages but not the sidebar toggle', () => {
    render(frame({}, '/p/example/window'));
    expect(screen.getByRole('button', { name: COLLAPSE })).toBeTruthy();

    fireEvent.click(screen.getByRole('link', { name: 'Next page' }));
    expect(screen.queryByRole('button', { name: /navigation panel/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Forward' })).toBeTruthy();
  });

  it('opens the real palette from the titlebar launcher', () => {
    const store = createStore();
    render(frame({}, '/next', store));
    const launcher = screen.getByRole('button', { name: 'Find anything' });
    expect(launcher.closest(CONTROLS)).not.toBeNull();
    fireEvent.click(launcher);
    expect(store.get(commandPaletteOpenAtom)).toBe('all');
    expect(launcher.getAttribute('aria-expanded')).toBe('true');
  });

  it('mixes actual overviews and recent threads, and selecting a row adds one entry', async () => {
    const store = renderHistory();
    go('Room');
    go('Thread');
    go('Room');
    go('Space overview');
    go('Space threads');
    go('Global threads');
    act(() => {
      const recents = makeRecentThreadsAtom(USER);
      const yesterday = Date.now() - 86_400_000;
      store.set(recents, {
        type: 'BUMP',
        roomId: PEOPLE,
        threadId: '$sample',
        openedAt: yesterday,
        summaryText: 'Sample topic',
      });
      store.set(recents, {
        type: 'BUMP',
        roomId: PEOPLE,
        threadId: '$reply',
        openedAt: yesterday - 1,
        summaryText: 'Duplicate of sample topic',
      });
    });
    const menu = openRecents();
    const rows = menu.getAllByRole('menuitem');
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('All threads'),
      expect.stringContaining('Overview'),
      expect.stringContaining('Sample room'),
      expect.stringContaining('Sample topic'),
    ]);
    const thread = menu.getByRole('menuitem', { name: /Sample topic/ });
    expect(thread.textContent).toContain('Sample people');
    fireEvent.keyDown(document.activeElement ?? historyButton(), { key: 'End' });
    expect(document.activeElement).toBe(thread);
    const index: unknown = window.history.state?.idx;
    fireEvent.click(thread);
    expect(new URLSearchParams(window.location.search).get('threadId')).toBe('$sample');
    expect(window.history.state?.idx).toBe(Number(index) + 1);
    expect(screen.queryByRole('menu')).toBeNull();
    const fromThread = openRecents();
    expect(fromThread.queryByRole('menuitem', { name: /Sample topic/i })).toBeNull();
    expect(fromThread.getAllByRole('menuitem', { name: /^All threads/ })).toHaveLength(2);
    act(() => store.set(archivedRoomsAtom, new Set([ROOM])));
    expect(fromThread.queryByRole('menuitem', { name: /Sample room/ })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? historyButton(), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(window.location.pathname).toBe('/threads/'));

    const overview = { name: /^Overview.*Sample space/ };
    const beforeOverview: unknown = window.history.state?.idx;
    fireEvent.click(openRecents().getByRole('menuitem', overview));
    expect(window.location.pathname).toBe(getSpaceLobbyPath(SPACE));
    expect(window.history.state?.idx).toBe(Number(beforeOverview) + 1);
    const fromOverview = openRecents();
    expect(fromOverview.queryByRole('menuitem', overview)).toBeNull();
    expect(fromOverview.getAllByRole('menuitem', { name: /^All threads/ })).toHaveLength(2);

    go('Open Space');
    expect(window.location.pathname).toBe(getSpacePath(SPACE));
    expect(openRecents().queryByRole('menuitem', overview)).toBeNull();
  });

  it('records All threads only when the active account actually opens it', () => {
    const signIn = (name: string, lastKnownPath: string) =>
      putSession({
        baseUrl: 'https://example.org',
        userId: `@${name}:example.org`,
        deviceId: 'DEVICE',
        accessToken: 'fake',
        lastKnownPath,
      }).sessionId;
    const store = createStore();
    const queryClient = new QueryClient();
    const page = (account: string) => (
      <Provider store={store}>
        <MatrixClientProvider value={mx}>
          <QueryClientProvider client={queryClient}>
            <BrowserRouter>
              <ClientLayout key={account} Chrome={DesktopTitlebarControls} nav={null}>
                <Link to="/threads/">Global threads</Link>
                <Link to="/home/">Home</Link>
              </ClientLayout>
            </BrowserRouter>
          </QueryClientProvider>
        </MatrixClientProvider>
      </Provider>
    );
    window.history.replaceState({ idx: 0 }, '', '/threads/');
    const { rerender } = render(page(signIn('alice', '/threads/')));
    // A switch in another tab keys a new account's shell onto the same history entry.
    act(() => rerender(page(signIn('bob', '/home/'))));
    expect(window.location.pathname).toBe('/home/');
    expect(window.history.state?.idx).toBe(0);
    expect(openRecents().queryByRole('menuitem', { name: /^All threads/ })).toBeNull();

    go('Global threads');
    go('Home');
    expect(openRecents().getByRole('menuitem', { name: /^All threads/ })).toBeTruthy();
  });

  it.each(['room', 'space threads'] as const)(
    'records only the visit-owned %s after Retry and a conflicting cached alias',
    async (kind) => {
      const space = kind === 'space threads';
      const alias = '#retained:example.org';
      const target = space ? SPACE : ROOM;
      const wrong = space ? '!other-space:example.org' : PEOPLE;
      const path = space ? getSpaceThreadsPath : getHomeRoomPath;
      const aliasPath = path(alias);
      const fixture = rooms.get(target);
      if (!fixture) throw new Error('Missing room fixture');
      const correctRoom = { ...fixture, name: 'Directory target' };
      const wrongRoom = {
        ...fixture,
        roomId: wrong,
        name: 'Conflicting cache target',
        getCanonicalAlias: () => alias,
      };
      let joinedTarget = false;
      let cachedWrong = false;
      const getRoomIdForAlias = vi
        .fn()
        .mockRejectedValueOnce(new HTTPError('Directory rejected the request', 403))
        .mockResolvedValueOnce({ room_id: target, servers: [] });
      const client = {
        ...mx,
        getRoomIdForAlias,
        getRooms: () => [
          ...(joinedTarget ? [correctRoom] : []),
          ...(cachedWrong ? [wrongRoom] : []),
        ],
        getRoom: (id: string) => {
          if (id === target && joinedTarget) return correctRoom;
          if (id === wrong && cachedWrong) return wrongRoom;
          return null;
        },
        getSyncState: () => SyncState.Syncing,
        on: vi.fn(),
        removeListener: vi.fn(),
      } as unknown as MatrixClient;
      function VisitProbe() {
        const answer = useContext(RoomRouteVisitContext)?.aliases.get(alias);
        const directory = answer?.directory;
        return (
          <>
            <Link to="/home/">Home</Link>
            {directory?.data && 'error' in directory.data && (
              <button type="button" onClick={() => void directory.refetch()}>
                Retry address
              </button>
            )}
            <output>{answer?.roomId}</output>
          </>
        );
      }
      putSession({
        baseUrl: 'https://example.org',
        userId: USER,
        deviceId: 'DEVICE',
        accessToken: 'fake',
      });
      window.history.replaceState({ idx: 0, key: `retained-${kind}` }, '', aliasPath);
      const store = createStore();
      const queryClient = new QueryClient();
      const { unmount } = render(
        <Provider store={store}>
          <MatrixClientProvider value={client}>
            <QueryClientProvider client={queryClient}>
              <ClientStartupProvider hasCompletedInitialSync>
                <BrowserRouter>
                  <ClientLayout Chrome={DesktopTitlebarControls} nav={null}>
                    <VisitProbe />
                  </ClientLayout>
                </BrowserRouter>
              </ClientStartupProvider>
            </QueryClientProvider>
          </MatrixClientProvider>
        </Provider>
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Retry address' }));
      await screen.findByText(target);
      expect(window.location.pathname).toBe(aliasPath);
      act(() => {
        cachedWrong = true;
        store.set(allRoomsAtom, { type: 'PUT', roomId: wrong });
      });
      expect(window.location.pathname).toBe(aliasPath);
      expect(screen.getByText(target)).toBeTruthy();
      act(() => {
        joinedTarget = true;
        store.set(allRoomsAtom, { type: 'PUT', roomId: target });
      });
      await waitFor(() =>
        expect(window.location.pathname.replace(/\/$/, '')).toBe(path(target).replace(/\/$/, ''))
      );
      go('Home');
      const menu = openRecents();
      expect(menu.getByRole('menuitem', { name: /Directory target/ })).toBeTruthy();
      expect(menu.queryByRole('menuitem', { name: /Conflicting cache target/ })).toBeNull();
      expect(getRoomIdForAlias.mock.calls).toEqual([[alias], [alias]]);
      unmount();
      queryClient.clear();
    }
  );

  it('records a settled bare event permalink as a room visit and omits it while current', () => {
    renderHistory([PEOPLE]);

    go('Room message');
    fireEvent.click(screen.getByRole('button', { name: 'Resolve room message' }));
    go('Global threads');
    expect(openRecents().getByRole('menuitem', { name: /Sample people/ })).toBeTruthy();

    go('Room message');
    fireEvent.click(screen.getByRole('button', { name: 'Resolve room message' }));
    const menu = openRecents();
    expect(menu.getByRole('menuitem', { name: /All threads/ })).toBeTruthy();
    expect(menu.queryByRole('menuitem', { name: /Sample people/ })).toBeNull();
  });

  it('does not count Open elsewhere as a Space All threads visit', () => {
    window.history.replaceState({ idx: 0 }, '', getOutsideNeedsYouPath(SPACE));
    renderHistory([SPACE]);
    const spaceOverview = { name: /All threads.*Sample space/ };

    go('Next page');
    expect(openRecents().queryByRole('menuitem', spaceOverview)).toBeNull();

    go('Space threads');
    go('Open elsewhere');
    fireEvent.click(openRecents().getByRole('menuitem', spaceOverview));
    expect(window.location.pathname).toBe(getSpaceThreadsPath(SPACE));
    expect(window.location.search).toBe('');
  });

  it('keeps the parent in the list during a same-room fork draft, but not on an ordinary thread route', () => {
    const store = renderHistory([PEOPLE]);
    act(() => {
      store.set(makeRecentThreadsAtom(USER), {
        type: 'BUMP',
        roomId: PEOPLE,
        threadId: '$sample',
        openedAt: Date.now(),
        summaryText: 'Sample topic',
      });
    });
    const match = { name: /Sample topic/ };
    go('Same-room fork');
    expect(openRecents().getByRole('menuitem', match)).toBeTruthy();
    go('Invalid fork');
    expect(openRecents().queryByRole('menuitem', match)).toBeNull();
  });

  it('does not record the destination room when a cross-room fork is opened and canceled', () => {
    renderHistory([ROOM, PEOPLE]);
    ['Room', 'Cross-room fork', 'Cancel fork', 'Global threads'].forEach(go);

    const menu = openRecents();
    expect(menu.getByRole('menuitem', { name: /Sample room/ })).toBeTruthy();
    expect(menu.queryByRole('menuitem', { name: /Sample people/ })).toBeNull();
  });

  it('tracks Navigation API entry changes and calls history only for enabled buttons', () => {
    const nav = Object.assign(new EventTarget(), { canGoBack: false, canGoForward: true });
    vi.stubGlobal('navigation', nav);
    const listen = vi.spyOn(nav, 'addEventListener');
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    const forward = vi.spyOn(window.history, 'forward').mockImplementation(() => undefined);
    render(frame());
    const backButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Back' });
    const forwardButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Forward' });

    expect(backButton.disabled).toBe(true);
    expect(forwardButton.disabled).toBe(false);
    fireEvent.click(backButton);
    fireEvent.click(forwardButton);
    expect(back).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledOnce();

    nav.canGoBack = true;
    nav.canGoForward = false;
    act(() => {
      nav.dispatchEvent(new Event('currententrychange'));
    });
    expect(backButton.disabled).toBe(false);
    expect(forwardButton.disabled).toBe(true);
    fireEvent.click(backButton);
    fireEvent.click(forwardButton);
    expect(back).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('link', { name: 'Next page' }));
    expect(listen).toHaveBeenCalledOnce();
  });

  it('uses the router index without the Navigation API and re-syncs on pushes and popstate', () => {
    render(frame());
    const backButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Back' });
    const forwardButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Forward' });
    expect(backButton.disabled).toBe(true);
    fireEvent.click(screen.getByRole('link', { name: 'Next page' }));
    expect(backButton.disabled).toBe(false);
    expect(forwardButton.disabled).toBe(true);

    // Keep the same location key so that only the popstate listener can update availability.
    window.history.replaceState({ ...window.history.state, idx: 'not a number' }, '');
    fireEvent.popState(window);
    expect(backButton.disabled).toBe(true);
    expect(forwardButton.disabled).toBe(true);
  });
});
