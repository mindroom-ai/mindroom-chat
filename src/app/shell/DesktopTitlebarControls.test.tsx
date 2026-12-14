// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { useContext } from 'react';
import { BrowserRouter, Link, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandPaletteOpenAtom } from '../command-palette/commandPaletteState';
import { makeRecentThreadsAtom } from '../event-store/threads/recentThreads';
import { archivedRoomsAtom } from '../matrix/state/archivedRooms';
import { allRoomsAtom } from '../matrix/state/roomList';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import type { DesktopBridge } from '../lib/desktopBridge';
import { getOutsideNeedsYouPath } from '../routes/pathSearchParam';
import { getSpaceThreadsPath } from '../routes/pathUtils';
import { DesktopPageNavContext, type DesktopPageNav } from '../sidebar/desktopPageNavState';
import { InRoomEventRouteContext } from '../timeline/inRoomEventRoute';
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
            <Link to={getSpaceThreadsPath(SPACE)}>Space threads</Link>
            <Link to={getOutsideNeedsYouPath(SPACE)}>Needs you elsewhere</Link>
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
      </BrowserRouter>
    </MatrixClientProvider>
  </Provider>
);

describe('DesktopTitlebarControls', () => {
  beforeEach(() => {
    setCustomTitlebar(true);
    vi.stubGlobal('navigation', undefined);
    window.history.replaceState({ idx: 0 }, '', '/');
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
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
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [ROOM, PEOPLE, SPACE] });
    render(frame({}, '/next', store));
    const go = (name: string) => fireEvent.click(screen.getByRole('link', { name }));
    const history = () => screen.getByRole('button', { name: 'Recently opened' });
    go('Room');
    go('Thread');
    go('Room');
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
    fireEvent.click(history());
    const menu = within(screen.getByRole('menu', { name: 'Recently opened' }));
    const rows = menu.getAllByRole('menuitem');
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('Sample space'),
      expect.stringContaining('Sample room'),
      expect.stringContaining('Sample topic'),
    ]);
    const thread = menu.getByRole('menuitem', { name: /Sample topic/ });
    expect(thread.textContent).toContain('Sample people');
    fireEvent.keyDown(document.activeElement ?? history(), { key: 'End' });
    expect(document.activeElement).toBe(thread);
    const index: unknown = window.history.state?.idx;
    fireEvent.click(thread);
    expect(new URLSearchParams(window.location.search).get('threadId')).toBe('$sample');
    expect(window.history.state?.idx).toBe(Number(index) + 1);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(history());
    const fromThread = within(screen.getByRole('menu', { name: 'Recently opened' }));
    expect(fromThread.queryByRole('menuitem', { name: /Sample topic/i })).toBeNull();
    expect(fromThread.getAllByRole('menuitem', { name: /^All threads/ })).toHaveLength(2);
    act(() => store.set(archivedRoomsAtom, new Set([ROOM])));
    expect(fromThread.queryByRole('menuitem', { name: /Sample room/ })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? history(), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(window.location.pathname).toBe('/threads/'));
  });

  it('records a settled bare event permalink as a room visit and omits it while current', () => {
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [PEOPLE] });
    render(frame({}, '/next', store));
    const openRecents = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Recently opened' }));
      return within(screen.getByRole('menu', { name: 'Recently opened' }));
    };

    fireEvent.click(screen.getByRole('link', { name: 'Room message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Resolve room message' }));
    fireEvent.click(screen.getByRole('link', { name: 'Global threads' }));
    expect(openRecents().getByRole('menuitem', { name: /Sample people/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('link', { name: 'Room message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Resolve room message' }));
    const menu = openRecents();
    expect(menu.getByRole('menuitem', { name: /All threads/ })).toBeTruthy();
    expect(menu.queryByRole('menuitem', { name: /Sample people/ })).toBeNull();
  });

  it('does not count Needs you elsewhere as a Space All threads visit', () => {
    window.history.replaceState({ idx: 0 }, '', getOutsideNeedsYouPath(SPACE));
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [SPACE] });
    render(frame({}, '/next', store));
    const go = (name: string) => fireEvent.click(screen.getByRole('link', { name }));
    const openRecents = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Recently opened' }));
      return within(screen.getByRole('menu', { name: 'Recently opened' }));
    };
    const spaceOverview = { name: /All threads.*Sample space/ };

    go('Next page');
    expect(openRecents().queryByRole('menuitem', spaceOverview)).toBeNull();

    go('Space threads');
    go('Needs you elsewhere');
    fireEvent.click(openRecents().getByRole('menuitem', spaceOverview));
    expect(window.location.pathname).toBe(getSpaceThreadsPath(SPACE));
    expect(window.location.search).toBe('');
  });

  it('does not record the destination room when a cross-room fork is opened and canceled', () => {
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [ROOM, PEOPLE] });
    render(frame({ canCollapse: false }, '/next', store));
    for (const name of ['Room', 'Cross-room fork', 'Cancel fork', 'Global threads']) {
      fireEvent.click(screen.getByRole('link', { name }));
    }

    fireEvent.click(screen.getByRole('button', { name: 'Recently opened' }));
    const menu = within(screen.getByRole('menu', { name: 'Recently opened' }));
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
