// @vitest-environment jsdom

import React, { useEffect } from 'react';
import { EventEmitter } from 'node:events';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Provider as JotaiProvider, createStore, useAtomValue } from 'jotai';
import {
  ClientEvent,
  ConnectionError,
  HTTPError,
  JoinRule,
  KnownMembership,
  MatrixError,
  SyncState,
  type Room,
} from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import {
  createBrowserRouter,
  MemoryRouter,
  Outlet,
  Route,
  RouterProvider,
  Routes,
  useLocation,
  useNavigate,
  useParams,
  type Location,
} from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRoomInputDraftKey, roomIdToMsgDraftAtomFamily } from '../composer/roomInputDrafts';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { ClientStartupProvider } from '../matrix/ClientStartupContext';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../matrix/state/roomList';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { useMentionClickHandler } from '../messages/useMentionClickHandler';
import { RoomRoute } from '../room/RoomRoute';
import { SpaceRouteProvider } from '../sidebar/space/Space';
import { PhoneNavDrawer } from '../sidebar/PhoneNavDrawer';
import { phoneNavDrawerOpenAtom } from '../navigation/phoneNavDrawer';
import { ClientLayout } from './ClientLayout';
import { ClientConfigProvider } from '../config/useClientConfig';
import {
  destinationNoticeAtom,
  pendingRoomDestinationAtom,
  useDestinationNavigator,
} from '../navigation/destinationContext';
import { runTopEdgeBackAction, SWIPE_PRIORITY } from '../navigation/interactiveSwipe';
import { roomSettingsAtom, RoomSettingsPage } from '../navigation/roomSettingsState';
import { useCloseRoomSettings } from '../navigation/useRoomSettingsState';
import { useDestinationReturnBack } from '../navigation/useDestinationReturnBack';
import { createUnsavedAnswers, UnsavedAnswersContext } from '../navigation/unsavedMessageAnswers';
import { useRoom } from '../matrix/hooks/useRoom';
import { useSpace } from '../matrix/hooks/useSpace';
import { useSelectedRoom } from '../navigation/useSelectedRoom';
import { useSelectedSpace } from '../navigation/useSelectedSpace';
import { parsePowerLevels } from '../matrix/protocol/powerLevels';
import { useRoomDestinations } from '../room/useRoomDestinations';
import { DestinationNavigatorProvider } from './DestinationNavigatorProvider';
import { getActiveSession, putSession } from '../matrix/session/sessions';
import {
  HistoryStackProvider,
  isReturnToRoom,
  readDestinationVisit,
  RETURN_TO_ROOM_STATE,
} from '../routes/historyStack';
import { getHomeRoomPath, getSpacePath, getSpaceThreadsPath } from '../routes/pathUtils';
import {
  HOME_ROOM_PATH,
  ROOM_LINK_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  SPACE_THREADS_PATH,
} from '../routes/paths';
import { defined } from '../../test/utils/defined';
import { followRouterSignalsInNode } from '../../test/utils/nodeSignalRequests';

vi.mock('../ui/page/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) => children,
  PageHeader: ({ children }: { children?: React.ReactNode }) => children,
}));
vi.mock('../avatars/RoomAvatar', () => ({
  RoomAvatar: ({ renderFallback }: { renderFallback: () => React.ReactNode }) => renderFallback(),
}));
vi.mock('../rooms/RoomCard.css', () => ({
  ActionButton: 'ActionButton',
  CardGrid: 'CardGrid',
  RoomCardBase: 'RoomCardBase',
  RoomCardTopic: 'RoomCardTopic',
}));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));
vi.mock('folds', async () => {
  const actual = await vi.importActual<typeof import('folds')>('folds');
  const Wrapper = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  return {
    ...actual,
    Overlay: ({
      open,
      children,
      backdrop,
    }: {
      open?: boolean;
      children?: React.ReactNode;
      backdrop?: React.ReactNode;
    }) => (open ? React.createElement(React.Fragment, null, backdrop, children) : null),
    OverlayBackdrop: Wrapper,
    OverlayCenter: Wrapper,
    Scroll: Wrapper,
  };
});

type RouteRoomFixture = Pick<
  Room,
  'roomId' | 'getMyMembership' | 'getCanonicalAlias' | 'getAltAliases' | 'isSpaceRoom'
>;

const defaultRoom: RouteRoomFixture = {
  roomId: '!room:example.org',
  getMyMembership: () => KnownMembership.Join,
  getCanonicalAlias: () => '#room:example.org',
  getAltAliases: () => [],
  isSpaceRoom: () => false,
};

const mockClientState = vi.hoisted(() => ({
  rooms: [] as RouteRoomFixture[],
  getRoomIdForAlias: vi.fn(),
  getRoomSummary: vi.fn(),
  joinRoom: vi.fn(),
  leave: vi.fn(),
}));

// A client of its own for each test: the servers a directory lookup names are kept per client.
const makeClientStub = (sync = new EventEmitter()) => ({
  getRooms: () => mockClientState.rooms,
  getRoom: (roomId: string) => mockClientState.rooms.find((room) => room.roomId === roomId) ?? null,
  getRoomIdForAlias: mockClientState.getRoomIdForAlias,
  getRoomSummary: mockClientState.getRoomSummary,
  joinRoom: mockClientState.joinRoom,
  leave: mockClientState.leave,
  getHomeserverUrl: () => 'https://matrix.example.org',
  getAccessToken: () => null,
  getSafeUserId: () => '@alice:example.org',
  getSyncState: (): SyncState => SyncState.Syncing,
  on: (event: ClientEvent, listener: (...args: unknown[]) => void) => {
    if (event === ClientEvent.Sync) sync.on(event, listener);
  },
  removeListener: (event: ClientEvent, listener: (...args: unknown[]) => void) => {
    if (event === ClientEvent.Sync) sync.removeListener(event, listener);
  },
});
let clientStub = makeClientStub();

mockClientState.rooms = [defaultRoom];

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => clientStub,
  useOptionalMatrixClient: () => clientStub,
}));
vi.mock('../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));
vi.mock('../matrix/session/useSessionStore', async () => {
  const sessions = await import('../matrix/session/sessions');
  return { useActiveSession: () => sessions.getActiveSession() };
});

const { getRoomIdForAlias } = mockClientState;

followRouterSignalsInNode();
afterEach(() => {
  localStorage.clear();
  clientStub = makeClientStub();
  mockClientState.rooms = [defaultRoom];
  mockClientState.getRoomIdForAlias.mockReset();
  mockClientState.getRoomSummary.mockReset();
  mockClientState.joinRoom.mockReset();
  mockClientState.leave.mockReset();
});

describe('ClientLayout with an alias the client knows', () => {
  it('keeps the page mounted while the room ID route replaces the address', async () => {
    putSession({
      baseUrl: 'https://matrix.example.org',
      userId: '@alice:example.org',
      deviceId: 'DEVICE',
      accessToken: 'fake',
    });
    const mounted = { count: 0, unmounted: 0 };
    let navigate: ReturnType<typeof useNavigate> | undefined;
    let location: Location | undefined;
    const Page = () => {
      useEffect(() => {
        mounted.count += 1;
        return () => {
          mounted.unmounted += 1;
        };
      }, []);
      return null;
    };
    const Probe = () => {
      navigate = useNavigate();
      location = useLocation();
      return null;
    };
    await act(async () => {
      create(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={['/home/!room%3Aexample.org']}>
            <Probe />
            <ClientLayout nav={null}>
              <Page />
            </ClientLayout>
          </MemoryRouter>
        </QueryClientProvider>
      );
    });
    expect(mounted.count).toBe(1);

    // A thread link the app built names the room by its alias.
    await act(async () => {
      void navigate?.('/home/%23room%3Aexample.org?threadId=%24root');
      await Promise.resolve();
    });

    expect(location?.pathname).toBe('/home/!room%3Aexample.org');
    expect(location?.search).toBe('?threadId=%24root');
    expect(getActiveSession()?.lastKnownPath).toBe('/home/!room%3Aexample.org?threadId=%24root');
    expect(mounted).toEqual({ count: 1, unmounted: 0 });
    expect(getRoomIdForAlias).not.toHaveBeenCalled();
  });
});

describe('ClientLayout with a data router whose page shows a new location late', () => {
  const signIn = () =>
    putSession({
      baseUrl: 'https://matrix.example.org',
      userId: '@alice:example.org',
      deviceId: 'DEVICE',
      accessToken: 'fake',
    });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50));

  /**
   * The app's routes in a browser router, and the router the page is given: it shows the
   * router's latest location a moment after the router has it, so the locations of the moment
   * between are never shown.
   */
  const mount = async (page: React.ReactElement) => {
    const router = createBrowserRouter([
      {
        element: (
          <ClientLayout nav={null}>
            <Outlet />
          </ClientLayout>
        ),
        children: [{ path: '/home/:roomIdOrAlias/:eventId?', element: page }],
      },
    ]);
    const lagging = Object.create(router, {
      subscribe: {
        value: (listener: Parameters<typeof router.subscribe>[0]) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          return router.subscribe((state, opts) => {
            clearTimeout(timer);
            timer = setTimeout(() => listener(state, opts), 20);
          });
        },
      },
    }) as typeof router;
    await act(async () => {
      create(
        <QueryClientProvider client={new QueryClient()}>
          <RouterProvider router={lagging} />
        </QueryClientProvider>
      );
      await settle();
    });
    return router;
  };

  it("leaves the address of a redirect made before the alias route's replacement", async () => {
    signIn();
    window.history.replaceState(null, '', '/home/!room%3Aexample.org?threadId=%24source');
    // The room page redirects a link to a thread's root into the thread, in place of the link,
    // in the same commit that shows the link's address; the same event's route again (the room
    // ID route of the link) is the open it handled (timeline/roomEventOpenController.ts).
    let redirects = 0;
    const RoomPage = () => {
      const navigate = useNavigate();
      const { eventId } = useParams();
      useEffect(() => {
        if (eventId !== '$root' || redirects > 0) return;
        redirects += 1;
        void navigate('/home/%23room%3Aexample.org?threadId=%24root', { replace: true });
      }, [navigate, eventId]);
      return null;
    };
    const router = await mount(<RoomPage />);

    // A link names the room by its alias.
    await act(async () => {
      await router.navigate('/home/%23room%3Aexample.org/%24root');
      await settle();
    });
    await act(settle);

    expect(router.state.location.pathname).toBe('/home/!room%3Aexample.org');
    expect(router.state.location.search).toBe('?threadId=%24root');
    router.dispose();
  });

  it('keeps the address of the first entry a step back returns to while an alias is looked up', async () => {
    signIn();
    let answer: (value: { room_id: string }) => void = () => undefined;
    getRoomIdForAlias.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    // The entry the page load started on, which the router wrote no key for.
    window.history.replaceState(null, '', '/home/!room%3Aexample.org');
    const router = await mount(<div />);
    expect(router.state.location.key).toBe('default');

    // An alias the client does not know: the homeserver's directory is asked.
    await act(async () => {
      await router.navigate('/home/%23other%3Aexample.org');
      await settle();
    });
    expect(getRoomIdForAlias).toHaveBeenCalledWith('#other:example.org');

    await act(async () => {
      await router.navigate(-1);
      for (let tick = 0; tick < 10 && router.state.location.key !== 'default'; tick += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(router.state.location.key).toBe('default');
      // The answer comes before the page shows the step back.
      answer({ room_id: '!other:example.org' });
      await settle();
    });
    await act(settle);

    expect(router.state.location.pathname).toBe('/home/!room%3Aexample.org');
    expect(window.location.pathname).toBe('/home/!room%3Aexample.org');
    router.dispose();
  });

  it('replaces the alias route the page load starts on with the room ID route', async () => {
    signIn();
    getRoomIdForAlias.mockResolvedValue({ room_id: '!other:example.org' });
    window.history.replaceState(null, '', '/home/%23other%3Aexample.org?threadId=%24root');
    const router = await mount(<div />);
    await act(settle);

    expect(router.state.location.pathname).toBe('/home/!other%3Aexample.org');
    expect(router.state.location.search).toBe('?threadId=%24root');
    router.dispose();
  });

  it('keeps what the entry says of its visit: the room the app’s Back returned to', async () => {
    signIn();
    getRoomIdForAlias.mockResolvedValue({ room_id: '!other:example.org' });
    window.history.replaceState(
      { usr: RETURN_TO_ROOM_STATE, key: 'returned', idx: 0 },
      '',
      '/home/%23other%3Aexample.org/%24event'
    );
    const router = await mount(<div />);
    await act(settle);

    expect(router.state.location.pathname).toBe('/home/!other%3Aexample.org/%24event');
    expect(isReturnToRoom(router.state.location.state)).toBe(true);
    router.dispose();
  });
});

describe('ClientLayout + RoomRoute + JoinBeforeNavigate alias handoff', () => {
  const signIn = () =>
    putSession({
      baseUrl: 'https://matrix.example.org',
      userId: '@alice:example.org',
      deviceId: 'DEVICE',
      accessToken: 'fake',
    });

  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
  // React commits only once an async act ends; directory, canonical navigation and summary
  // are separate commits. Wait for what the person can actually click, not a fixed delay.
  const findButton = (renderer: ReactTestRenderer, label: string) =>
    renderer.root.findAllByType('button').find((node) => textOf(node) === label);
  const waitForButton = (renderer: ReactTestRenderer, label: string) =>
    vi.waitFor(async () => {
      await act(flush);
      const button = findButton(renderer, label);
      expect(button).toBeDefined();
      return button!;
    });

  /**
   * The room and space routes at `initialEntry`. `beside` renders next to the layout, `roomPage`
   * is the page of a joined room, and `prepare` fills the store before the first render.
   */
  const renderWithRoomRoute = async (
    initialEntry: string,
    beside?: React.ReactElement,
    {
      roomPage = <div data-joined-room />,
      prepare,
      destinations = false,
      rail,
      phone = false,
      initialSync = true,
    }: {
      roomPage?: React.ReactElement;
      prepare?: (store: ReturnType<typeof createStore>) => void;
      destinations?: boolean;
      rail?: React.ReactNode;
      phone?: boolean;
      initialSync?: boolean;
    } = {}
  ) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const store = createStore();
    prepare?.(store);
    let renderer!: ReactTestRenderer;
    let completeStartup = () => {};
    function Startup({ children }: React.PropsWithChildren) {
      const [ready, setReady] = React.useState(initialSync);
      completeStartup = () => setReady(true);
      return (
        <ClientStartupProvider hasCompletedInitialSync={ready}>{children}</ClientStartupProvider>
      );
    }
    const unsavedAnswers = createUnsavedAnswers();
    const DestinationScope = destinations
      ? ({ children }: React.PropsWithChildren) => (
          <DestinationNavigatorProvider unsavedAnswers={unsavedAnswers}>
            <UnsavedAnswersContext value={unsavedAnswers}>{children}</UnsavedAnswersContext>
          </DestinationNavigatorProvider>
        )
      : React.Fragment;
    await act(async () => {
      renderer = create(
        <QueryClientProvider client={queryClient}>
          <JotaiProvider store={store}>
            <Startup>
              <MemoryRouter initialEntries={[initialEntry]}>
                <ClientConfigProvider value={{}}>
                  <ScreenSizeProvider value={phone ? ScreenSize.Mobile : ScreenSize.Desktop}>
                    <DestinationScope>
                      <ClientLayout
                        nav={rail}
                        phoneNavDrawer={phone && <PhoneNavDrawer nav={rail} />}
                        wrap={(frame) => (
                          <>
                            {beside}
                            {frame}
                          </>
                        )}
                      >
                        <Routes>
                          <Route
                            path={HOME_ROOM_PATH}
                            element={<RoomRoute>{roomPage}</RoomRoute>}
                          />
                          <Route
                            path={ROOM_LINK_PATH}
                            element={<RoomRoute redirectToCanonical>{roomPage}</RoomRoute>}
                          />
                          <Route
                            path={SPACE_PATH}
                            element={
                              <SpaceRouteProvider>
                                <Outlet />
                              </SpaceRouteProvider>
                            }
                          >
                            <Route path={SPACE_THREADS_PATH} element={roomPage} />
                            <Route
                              path={SPACE_ROOM_PATH}
                              element={<RoomRoute>{roomPage}</RoomRoute>}
                            />
                          </Route>
                        </Routes>
                      </ClientLayout>
                    </DestinationScope>
                  </ScreenSizeProvider>
                </ClientConfigProvider>
              </MemoryRouter>
            </Startup>
          </JotaiProvider>
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await flush();
    });
    return { renderer, queryClient, store, completeStartup };
  };

  const textOf = (node: unknown): string =>
    typeof node === 'string'
      ? node
      : ((node as { children?: unknown[] }).children ?? []).map(textOf).join('');

  it.each(['known alias', 'directory alias', 'directory alias after departure'])(
    'keeps a delayed destination on the same verified visit: %s',
    async (scenario) => {
      signIn();
      const alias = scenario === 'known alias' ? '#room:example.org' : '#directory:example.org';
      const threadId = '$network-root';
      const origin = { roomId: '!origin:example.org', threadId: '$draft' };
      const source = '/home/!room%3Aexample.org';
      let navigate!: ReturnType<typeof useNavigate>;
      let location!: Location;
      let open!: ReturnType<typeof useDestinationNavigator>['open'];
      let finishLookup: ((room: { room_id: string }) => void) | undefined;
      const show = vi.fn();
      let resolveThread!: () => void;
      if (scenario !== 'known alias') {
        // The shell holds the outlet until this visit's directory answer arrives.
        getRoomIdForAlias.mockReturnValue(new Promise((resolve) => (finishLookup = resolve)));
      }
      const Probe = () => {
        navigate = useNavigate();
        location = useLocation();
        ({ open } = useDestinationNavigator());
        return null;
      };
      // Keep the real RoomRoute, navigator and handoff consumer. Only pin the root's readiness.
      const stateEvent = { getStateEvents: () => null };
      const room = {
        ...defaultRoom,
        client: clientStub,
        name: 'Field notes',
        getLiveTimeline: () => ({ getState: () => stateEvent }),
        on: vi.fn(),
        removeListener: vi.fn(),
      } as unknown as Room;
      mockClientState.rooms = [room];
      const Hosted = () => {
        const [routeReady, setRouteReady] = React.useState(false);
        resolveThread = () => setRouteReady(true);
        const { search, state } = useLocation();
        const routedThreadId = new URLSearchParams(search).get('threadId') ?? undefined;
        useRoomDestinations({
          room: useRoom(),
          threadId: routeReady ? routedThreadId : undefined,
          routedThreadId,
          routeReady: routeReady || !routedThreadId,
          visitId: readDestinationVisit(state)?.visitId,
          hasMindroomAgents: true,
          classic: false,
          powerLevels: parsePowerLevels({}),
          panels: [
            {
              id: 'members',
              open: false,
              destination: { id: 'room/panel/members' },
              show,
            },
          ],
          request: (_id, showPanel) => showPanel(),
          computer: { agents: [], open: false, controlling: false, toggle: vi.fn(), show: vi.fn() },
          canvas: { enabled: false, inCall: false, loadContext: '', show: vi.fn() },
        });
        return null;
      };
      const { renderer, queryClient, store } = await renderWithRoomRoute(source, <Probe />, {
        destinations: true,
        roomPage: <Hosted />,
      });
      await act(async () =>
        open({
          destination: 'room/panel/members',
          params: { room: alias, thread: threadId },
          source: origin,
        })
      );
      if (scenario !== 'known alias') {
        expect(getRoomIdForAlias).toHaveBeenCalledWith(alias);
        expect(store.get(pendingRoomDestinationAtom)).toMatchObject({ roomId: alias });
      }
      if (scenario === 'directory alias after departure') {
        await act(async () => void navigate(-1));
        expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
      }
      await act(async () => {
        finishLookup?.({ room_id: room.roomId });
        await flush();
      });
      if (scenario === 'directory alias after departure') {
        expect(location.pathname).toBe(source);
        getRoomIdForAlias.mockResolvedValue({ room_id: room.roomId });
        await act(async () => {
          void navigate(1);
          await flush();
        });
      } else {
        expect(location.pathname).toBe(source);
        expect(store.get(pendingRoomDestinationAtom)).toMatchObject({
          roomId: room.roomId,
          request: { source: origin },
        });
      }
      expect(location.search).toBe(`?threadId=${encodeURIComponent(threadId)}`);
      expect(readDestinationVisit(location.state)).toMatchObject({ kind: 'room' });
      expect(show).not.toHaveBeenCalled();
      await act(async () => resolveThread());
      if (scenario === 'directory alias after departure') expect(show).not.toHaveBeenCalled();
      else expect(show).toHaveBeenCalledExactlyOnceWith('presentation');
      expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
      act(() => renderer.unmount());
      queryClient.clear();
    }
  );

  it.each(['known', 'directory', 'departed', 'MindRoom'] as const)(
    'uses the same joined space settings owner through aliases: %s',
    async (scenario) => {
      signIn();
      const alias = '#space:example.org';
      const spaceId = '!space:example.org';
      const threadId = '$draft';
      const source = '/home/!room%3Aexample.org?threadId=%24draft#here';
      const draft: Descendant[] = [
        { type: 'paragraph', children: [{ text: 'Before opening settings' }] },
      ];
      const space = {
        ...defaultRoom,
        roomId: spaceId,
        getCanonicalAlias: () => (scenario === 'known' ? alias : null),
        isSpaceRoom: () => true,
      } as unknown as Room;
      mockClientState.rooms = [defaultRoom, space];
      let navigate!: ReturnType<typeof useNavigate>;
      let location!: Location;
      let close!: ReturnType<typeof useCloseRoomSettings>;
      let open!: ReturnType<typeof useDestinationNavigator>['open'];
      let finishLookup!: (result: { room_id: string }) => void;
      getRoomIdForAlias.mockReturnValue(new Promise((resolve) => (finishLookup = resolve)));
      const DraftedRoom = () => {
        const key = getRoomInputDraftKey(
          clientStub.getSafeUserId(),
          useRoom().roomId,
          new URLSearchParams(useLocation().search).get('threadId') ?? undefined
        );
        const threadDraft = useAtomValue(roomIdToMsgDraftAtomFamily(key));
        return <div data-drafted-room>{JSON.stringify(threadDraft)}</div>;
      };
      const Probe = () => {
        useDestinationReturnBack();
        navigate = useNavigate();
        location = useLocation();
        close = useCloseRoomSettings();
        ({ open } = useDestinationNavigator());
        return null;
      };
      const { renderer, queryClient, store } = await renderWithRoomRoute(
        source,
        <ScreenSizeProvider value={ScreenSize.Mobile}>
          <HistoryStackProvider sessionId={getActiveSession()?.sessionId}>
            <Probe />
          </HistoryStackProvider>
        </ScreenSizeProvider>,
        {
          destinations: true,
          roomPage: <DraftedRoom />,
          prepare: (draftStore) =>
            draftStore.set(
              roomIdToMsgDraftAtomFamily(
                getRoomInputDraftKey(clientStub.getSafeUserId(), defaultRoom.roomId, threadId)
              ),
              draft
            ),
        }
      );
      const origin = location;
      await act(async () =>
        open({
          destination:
            scenario === 'MindRoom' ? 'room/settings/mindroom' : 'room/settings/developer-tools',
          params: { room: alias },
          source: { roomId: defaultRoom.roomId, threadId },
          returnToOrigin: true,
        })
      );
      await act(flush);
      if (scenario !== 'known') {
        expect(store.get(pendingRoomDestinationAtom)).toMatchObject({ roomId: alias });
        expect(store.get(roomSettingsAtom)).toBeUndefined();
        if (scenario === 'departed') await act(async () => void navigate(-1));
        await act(async () => {
          finishLookup({ room_id: spaceId });
          await flush();
        });
        if (scenario === 'departed') await act(async () => void navigate(1));
      }
      if (scenario === 'departed' || scenario === 'MindRoom') {
        expect(store.get(roomSettingsAtom)).toBeUndefined();
        expect(store.get(destinationNoticeAtom)).toBe(
          scenario === 'MindRoom' ? 'roomUnavailable' : undefined
        );
      } else {
        expect(store.get(roomSettingsAtom)).toMatchObject({
          roomId: spaceId,
          page: RoomSettingsPage.DeveloperToolsPage,
          request: 1,
        });
        expect(store.get(destinationNoticeAtom)).toBeUndefined();
      }
      expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
      try {
        if (scenario === 'directory') {
          const space = getSpacePath(spaceId);
          expect(location.pathname).toBe(space);
          await act(async () => close());
          await act(async () => void runTopEdgeBackAction(SWIPE_PRIORITY.PAGE - 1));
          expect(location).toEqual(origin);
          expect(renderer.root.findByProps({ 'data-drafted-room': true }).children).toEqual([
            JSON.stringify(draft),
          ]);
          await act(async () => void navigate(1));
          expect(location.pathname).toBe(space);
          expect(store.get(roomSettingsAtom)).toBeUndefined();
        } else if (scenario === 'known') {
          expect(location).toEqual(origin);
        }
      } finally {
        act(() => renderer.unmount());
        queryClient.clear();
      }
    }
  );

  it('passes directory servers to getRoomSummary and joinRoom for an unjoined remote alias', async () => {
    signIn();
    mockClientState.getRoomIdForAlias.mockResolvedValue({
      room_id: '!remote:other.example.org',
      servers: ['other.example.org'],
    });
    mockClientState.getRoomSummary.mockResolvedValue({
      room_id: '!remote:other.example.org',
      name: 'Field notes',
      topic: 'Ridge readings',
      join_rule: JoinRule.Public,
      num_joined_members: 4,
    });
    mockClientState.joinRoom.mockResolvedValue({ roomId: '!remote:other.example.org' });

    const { renderer, queryClient } = await renderWithRoomRoute(
      '/home/%23remote%3Aother.example.org'
    );

    expect(mockClientState.getRoomIdForAlias).toHaveBeenCalledWith('#remote:other.example.org');
    expect(mockClientState.getRoomSummary).toHaveBeenCalledWith('!remote:other.example.org', [
      'other.example.org',
    ]);

    const joinButton = await waitForButton(renderer, 'Join');

    await act(async () => {
      (joinButton?.props.onClick as () => void)?.();
      await flush();
    });

    expect(mockClientState.joinRoom).toHaveBeenCalledWith('!remote:other.example.org', {
      viaServers: ['other.example.org'],
    });

    act(() => renderer.unmount());
    queryClient.clear();
  });

  it('closes the phone drawer when an alias lookup releases a preview without replacing', async () => {
    signIn();
    let finish!: (error: HTTPError) => void;
    getRoomIdForAlias.mockImplementation(
      () =>
        new Promise((_, reject) => {
          finish = reject;
        })
    );
    let navigate!: ReturnType<typeof useNavigate>;
    function Probe() {
      navigate = useNavigate();
      return null;
    }
    const { renderer, queryClient, store } = await renderWithRoomRoute('/home/', <Probe />, {
      phone: true,
    });
    await act(async () => store.set(phoneNavDrawerOpenAtom, true));
    await act(async () => void navigate(getHomeRoomPath('#missing:example.org')));
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
    await act(async () => finish(new HTTPError('Directory rejected the request', 403)));
    await waitForButton(renderer, 'Retry room info');
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
    act(() => renderer.unmount());
    queryClient.clear();
  });

  const recoveryCases = [
    ['startup', 'early', 503],
    ['startup', 'late', 503],
    ['reconnect', 'early', 503],
    ['reconnect', 'late', 503],
    ['reconnect', 'manual', 503],
    ['warm startup', 'early', 503],
    ['startup', 'hopeless', 503],
    ['startup', 'late', 500],
    ['startup', 'late', 502],
    ['startup', 'hopeless', 504],
    ['reconnect', 'late', 'connection'],
  ] as const;
  it.each(recoveryCases)(
    'recovers an initial routed directory failure once on %s (%s, %s)',
    async (scenario, outcome, failure) => {
      signIn();
      const sync = new EventEmitter();
      const startup = scenario === 'startup';
      const late = outcome === 'late' || outcome === 'hopeless';
      let syncState = scenario === 'reconnect' ? SyncState.Error : SyncState.Prepared;
      clientStub = { ...makeClientStub(sync), getSyncState: () => syncState };
      const alias = '#recover:example.org';
      const roomId = '!recover:example.org';
      const answer = { room_id: roomId, servers: ['relay.example.org'] };
      const unavailable =
        failure === 'connection'
          ? new ConnectionError('Directory request failed')
          : startup && failure === 503
            ? new MatrixError({ errcode: 'M_UNKNOWN', error: 'Unavailable' }, failure)
            : new HTTPError('Directory unavailable', failure);
      let failFirst!: (error: Error) => void;
      let finishRetry!: (value: typeof answer | Promise<never>) => void;
      getRoomIdForAlias
        .mockImplementationOnce(() =>
          late
            ? new Promise((_, reject) => {
                failFirst = reject;
              })
            : Promise.reject(unavailable)
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishRetry = resolve;
            })
        )
        .mockResolvedValueOnce(answer);
      mockClientState.getRoomSummary.mockResolvedValue({
        room_id: roomId,
        name: 'Recovered room',
        join_rule: JoinRule.Public,
      });
      const { renderer, queryClient, completeStartup } = await renderWithRoomRoute(
        getHomeRoomPath(alias),
        undefined,
        { initialSync: !startup }
      );
      if (startup || late) expect(findButton(renderer, 'Retry room info')).toBeUndefined();
      else await waitForButton(renderer, 'Retry room info');
      expect(getRoomIdForAlias.mock.calls).toEqual([[alias]]);
      expect(mockClientState.getRoomSummary).not.toHaveBeenCalled();

      const emitSync = (previous: SyncState) => {
        syncState = SyncState.Syncing;
        sync.emit(ClientEvent.Sync, SyncState.Syncing, previous);
      };
      const reconnect = () => emitSync(SyncState.Error);
      if (outcome === 'manual') {
        const retry = await waitForButton(renderer, 'Retry room info');
        await act(async () => (retry.props.onClick as () => void)());
      }
      await act(async () => {
        emitSync(syncState);
        if (startup) completeStartup();
      });
      if (late) {
        expect(getRoomIdForAlias.mock.calls).toEqual([[alias]]);
        await act(async () => failFirst(unavailable));
      }
      await vi.waitFor(() => expect(getRoomIdForAlias.mock.calls).toEqual([[alias], [alias]]));
      await act(async () => reconnect());
      expect(getRoomIdForAlias.mock.calls).toEqual([[alias], [alias]]);
      if (outcome === 'hopeless') {
        await act(async () => finishRetry(Promise.reject(unavailable)));
        const retry = await waitForButton(renderer, 'Retry room info');
        await act(async () => reconnect());
        expect(getRoomIdForAlias.mock.calls).toEqual([[alias], [alias]]);
        expect(mockClientState.getRoomSummary).not.toHaveBeenCalled();
        await act(async () => (retry.props.onClick as () => void)());
      } else {
        await act(async () => finishRetry(answer));
      }
      await waitForButton(renderer, 'Join');
      await act(async () => reconnect());
      expect(getRoomIdForAlias).toHaveBeenCalledTimes(outcome === 'hopeless' ? 3 : 2);
      expect(mockClientState.getRoomSummary).toHaveBeenCalledExactlyOnceWith(
        roomId,
        answer.servers
      );
      expect(mockClientState.joinRoom).not.toHaveBeenCalled();
      act(() => renderer.unmount());
      queryClient.clear();
    }
  );

  const manualCases = [
    ['forbidden', 403],
    ['not found', 404],
    ['rate-limited', 429],
    ['malformed', undefined],
    ['left', 503],
    ['deactivated', 503],
  ] as const;
  it.each(manualCases)(
    'does not automatically retry a %s directory lookup',
    async (scenario, status) => {
      signIn();
      const alias = '#no-recovery:example.org';
      let finish!: () => void;
      getRoomIdForAlias.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () => {
              if (status === undefined) resolve({ room_id: '#not-an-id:example.org' });
              else reject(new HTTPError('Directory failed', status));
            };
          })
      );
      const sync = new EventEmitter();
      clientStub = makeClientStub(sync);
      let navigate!: ReturnType<typeof useNavigate>;
      let deactivate = () => {};
      function Probe() {
        navigate = useNavigate();
        const mx = useMatrixClient();
        deactivate = () => markClientDeactivated(mx);
        return null;
      }
      const { renderer, queryClient, completeStartup } = await renderWithRoomRoute(
        getHomeRoomPath(alias),
        <Probe />,
        { initialSync: false }
      );
      if (scenario === 'left') await act(async () => void navigate('/home/'));
      if (scenario === 'deactivated') deactivate();
      await act(async () => completeStartup());
      await act(async () => finish());
      await act(async () => {
        sync.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);
        await flush();
      });
      expect(getRoomIdForAlias.mock.calls).toEqual([[alias]]);
      expect(mockClientState.getRoomSummary).not.toHaveBeenCalled();
      if (scenario !== 'left' && scenario !== 'deactivated') {
        await waitForButton(renderer, 'Retry room info');
      }
      act(() => renderer.unmount());
      queryClient.clear();
    }
  );

  it.each(['wrong ID', 'null'])('retries a %s summary on the verified ID', async (bad) => {
    signIn();
    const alias = '#summary:example.org';
    const roomId = '!summary:example.org';
    const servers = ['relay.example.org'];
    getRoomIdForAlias
      .mockRejectedValueOnce(new HTTPError('Directory rejected the request', 403))
      .mockResolvedValueOnce({ room_id: roomId, servers });
    mockClientState.getRoomSummary
      .mockResolvedValueOnce(
        bad === 'null' ? null : { room_id: '!other:example.org', name: 'Wrong room' }
      )
      .mockResolvedValueOnce({
        room_id: roomId,
        name: 'Verified room',
        join_rule: JoinRule.Public,
      });
    const { renderer, queryClient } = await renderWithRoomRoute(getHomeRoomPath(alias));
    const press = async (label: string) => {
      const button = await waitForButton(renderer, label);
      await act(async () => (button.props.onClick as () => void)());
    };
    await press('Retry room info');
    await vi.waitFor(() => expect(mockClientState.getRoomSummary).toHaveBeenCalledOnce());
    await act(flush);
    expect(findButton(renderer, 'Join')).toBeUndefined();
    expect(textOf(renderer.root)).not.toContain('Wrong room');
    await press('Retry room info');
    await press('Join');
    expect(getRoomIdForAlias.mock.calls).toEqual([[alias], [alias]]);
    expect(mockClientState.getRoomSummary.mock.calls).toEqual([
      [roomId, servers],
      [roomId, servers],
    ]);
    expect(mockClientState.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, {
      viaServers: servers,
    });
    act(() => renderer.unmount());
    queryClient.clear();
  });

  it('offers a fresh re-invitation before sync with cached Leave, without destructive actions', async () => {
    signIn();
    const { roomId } = defaultRoom;
    mockClientState.rooms = [
      { ...defaultRoom, getMyMembership: () => KnownMembership.Leave },
    ] as Room[];
    mockClientState.getRoomSummary.mockResolvedValue({
      room_id: roomId,
      name: 'Return to Harbor',
      join_rule: JoinRule.Invite,
      membership: KnownMembership.Invite,
    });
    mockClientState.joinRoom.mockResolvedValue({ roomId });
    const { renderer, queryClient } = await renderWithRoomRoute(getHomeRoomPath(roomId));
    const button = (label: string) =>
      renderer.root.findAllByType('button').find((node) => textOf(node) === label);
    expect(button('Join')?.props.disabled).toBe(false);
    expect(button('Decline')).toBeUndefined();
    expect(button('Forget Room')).toBeUndefined();
    await act(async () => (button('Join')?.props.onClick as () => void)());
    expect(mockClientState.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, {
      viaServers: undefined,
    });
    act(() => renderer.unmount());
    queryClient.clear();
  });

  it.each(['failed', 'retried'] as const)(
    'rechecks joined aliases after a %s directory lookup without overriding an answer',
    async (scenario) => {
      signIn();
      const alias = '#harbor:example.org';
      const local = '!local:example.org';
      const remote = '!remote:example.org';
      const path = (id: string) => getHomeRoomPath(id, '$reply%2Fx').replace(/\/$/, '');
      const suffix = '?threadId=%24root&focusEvent=1#here';
      let membership = KnownMembership.Invite;
      mockClientState.rooms = [
        {
          ...defaultRoom,
          roomId: '!decoy:example.org',
          getCanonicalAlias: () => alias,
          getMyMembership: () => KnownMembership.Invite,
        },
        {
          ...defaultRoom,
          roomId: local,
          getCanonicalAlias: () => null,
          getAltAliases: () => [alias],
          getMyMembership: () => membership,
        },
      ] as Room[];
      let answerRetry!: (value: { room_id: string; servers: string[] }) => void;
      getRoomIdForAlias
        .mockRejectedValueOnce(new HTTPError('Directory rejected the request', 403))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              answerRetry = resolve;
            })
        );
      mockClientState.getRoomSummary.mockResolvedValue({
        room_id: remote,
        name: 'Remote Harbor',
        join_rule: JoinRule.Public,
      });
      let location!: Location;
      function Probe() {
        location = useLocation();
        return null;
      }
      function Landing() {
        return <div data-open={useRoom().roomId} />;
      }
      const { renderer, queryClient, store } = await renderWithRoomRoute(
        `${path(alias)}${suffix}`,
        <Probe />,
        { roomPage: <Landing /> }
      );
      const retry = await waitForButton(renderer, 'Retry room info');
      if (scenario === 'retried') {
        await act(async () => (retry.props.onClick as () => void)());
      }
      await act(async () => {
        membership = KnownMembership.Join;
        store.set(allRoomsAtom, { type: 'PUT', roomId: local });
      });
      if (scenario === 'failed') {
        expect(location.pathname).toBe(path(local));
        expect(renderer.root.findByProps({ 'data-open': local })).toBeDefined();
        expect(getRoomIdForAlias).toHaveBeenCalledOnce();
      } else {
        expect(location.pathname).toBe(path(alias));
        await act(async () => answerRetry({ room_id: remote, servers: [] }));
        await waitForButton(renderer, 'Join');
        expect(location.pathname).toBe(path(alias));
        expect(renderer.root.findAllByProps({ 'data-open': local })).toHaveLength(0);
        expect(getRoomIdForAlias).toHaveBeenCalledTimes(2);
        expect(mockClientState.getRoomSummary).toHaveBeenCalledExactlyOnceWith(remote, []);
      }
      expect(`${location.search}${location.hash}`).toBe(suffix);
      expect(mockClientState.joinRoom).not.toHaveBeenCalled();
      act(() => renderer.unmount());
      queryClient.clear();
    }
  );

  it.each(['room event', 'space threads'] as const)(
    'selects the directory-only %s after Retry and joined sync',
    async (target) => {
      signIn();
      const space = target === 'space threads';
      const alias = '#harbor:example.org';
      const roomId = '!harbor%2Feast:example.org';
      const path = (address: string) =>
        space ? getSpaceThreadsPath(address) : getHomeRoomPath(address, '$reply%2Fx');
      const search = '?threadId=%24root&focusEvent=1&viaServers=relay.example.org';
      const hash = '#here';
      const state = { openedFrom: 'link' };
      getRoomIdForAlias
        .mockRejectedValueOnce(new HTTPError('Directory rejected the request', 403))
        .mockResolvedValueOnce({ room_id: roomId, servers: ['directory.example.org'] })
        .mockRejectedValue(new HTTPError('No more lookups', 503));
      mockClientState.getRoomSummary.mockResolvedValue({
        room_id: roomId,
        name: 'Harbor',
        join_rule: JoinRule.Public,
      });
      mockClientState.joinRoom.mockResolvedValue({ roomId });
      let navigate!: ReturnType<typeof useNavigate>;
      let location!: Location;
      function Probe() {
        navigate = useNavigate();
        location = useLocation();
        return null;
      }
      function Rail() {
        return <div data-selected-space={useSelectedSpace()} />;
      }
      function RoomPage() {
        return <div data-open-room={useRoom().roomId} data-selected-room={useSelectedRoom()} />;
      }
      function SpacePage() {
        return <div data-open-space={useSpace().roomId} />;
      }
      const { renderer, queryClient, store } = await renderWithRoomRoute('/home/', <Probe />, {
        roomPage: space ? <SpacePage /> : <RoomPage />,
        rail: <Rail />,
      });
      const click = async (label: string) => {
        const button = await waitForButton(renderer, label);
        await act(async () => (button.props.onClick as () => void)());
      };
      await act(async () => {
        void navigate(`${path(alias)}${search}${hash}`, { state });
        await flush();
      });
      await click('Retry room info');
      await waitForButton(renderer, 'Join');
      expect(location.pathname).toBe(path(alias).replace(/\/$/, ''));
      expect(getActiveSession()?.lastKnownPath).toBe(`${location.pathname}${search}`);
      await click('Join');
      expect(mockClientState.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, {
        viaServers: ['relay.example.org'],
      });
      await act(async () => {
        mockClientState.rooms = [
          { ...defaultRoom, roomId, getCanonicalAlias: () => null, isSpaceRoom: () => space },
        ] as Room[];
        store.set(allRoomsAtom, { type: 'PUT', roomId });
      });
      if (space) {
        expect(renderer.root.findByProps({ 'data-open-space': roomId })).toBeDefined();
        expect(renderer.root.findByProps({ 'data-selected-space': roomId })).toBeDefined();
      } else {
        expect(renderer.root.findByProps({ 'data-open-room': roomId }).props).toMatchObject({
          'data-selected-room': roomId,
        });
      }
      expect(location).toMatchObject({
        pathname: path(roomId).replace(/\/$/, ''),
        search,
        hash,
        state,
      });
      const idPath = path(roomId).replace(/\/$/, '');
      expect(getActiveSession()?.lastKnownPath).toBe(`${idPath}${search}`);
      expect(getRoomIdForAlias.mock.calls).toEqual([[alias], [alias]]);
      await act(async () => void navigate(-1));
      expect(location.pathname).toBe('/home/');
      act(() => renderer.unmount());
      queryClient.clear();
    }
  );

  it.each(['preview', 'joined', 'Back', 'known joined'] as const)(
    'never uses the previous directory result on a new %s visit',
    async (mode) => {
      signIn();
      const alias = '#moving:example.org';
      const first = '!first:example.org';
      const next = '!next:example.org';
      const path = `/${mode === 'Back' ? 'home' : 'room'}/${encodeURIComponent(alias)}/%24reply?threadId=%24root&focusEvent=1#here`;
      const firstAnswer = { room_id: first, servers: ['old.example.org'] };
      const nextAnswer = { room_id: next, servers: ['new.example.org'] };
      getRoomIdForAlias.mockRejectedValue(new HTTPError('Directory rejected the request', 403));
      mockClientState.getRoomSummary.mockImplementation(async (id: string) => ({
        room_id: id,
        name: id === first ? 'First Wharf' : 'Next Wharf',
        join_rule: JoinRule.Public,
      }));
      let navigate!: ReturnType<typeof useNavigate>;
      let location!: Location;
      function Probe() {
        navigate = useNavigate();
        location = useLocation();
        return null;
      }
      function Joined() {
        return <div data-joined-id={useRoom().roomId} />;
      }
      const { renderer, queryClient, store } = await renderWithRoomRoute(path, <Probe />, {
        roomPage: <Joined />,
      });
      const button = (label: string) =>
        renderer.root.findAllByType('button').find((node) => textOf(node) === label);
      expect(button('Retry room info')).toBeDefined();
      const failedCount = getRoomIdForAlias.mock.calls.length;
      getRoomIdForAlias.mockResolvedValue(firstAnswer);
      await act(async () => {
        button('Retry room info')?.props.onClick();
      });
      await waitForButton(renderer, 'Join');
      expect(textOf(renderer.root)).toContain('First Wharf');
      const retryCount = getRoomIdForAlias.mock.calls.length;
      expect(failedCount).toBe(1);
      expect(retryCount).toBe(2);
      if (mode === 'joined') {
        mockClientState.joinRoom.mockResolvedValue({ roomId: first });
        await act(async () => button('Join')?.props.onClick());
        act(() => {
          mockClientState.rooms = [
            { ...defaultRoom, roomId: first, getCanonicalAlias: () => null },
          ];
          store.set(allRoomsAtom, { type: 'PUT', roomId: first });
        });
        expect(renderer.root.findByProps({ 'data-joined-id': first })).toBeDefined();
        expect(location.pathname).toBe('/home/!first%3Aexample.org/%24reply');
        expect(getRoomIdForAlias).toHaveBeenCalledTimes(retryCount);
      }
      await act(async () => void navigate('/home/'));
      if (mode === 'known joined') {
        // Synced room state is actionable right away, not yesterday's directory answer.
        mockClientState.rooms = [{ ...defaultRoom, roomId: next, getCanonicalAlias: () => alias }];
        await act(async () => void navigate(path));
        expect(renderer.root.findByProps({ 'data-joined-id': next })).toBeDefined();
        expect(textOf(renderer.root)).not.toContain('First Wharf');
        expect(mockClientState.joinRoom).not.toHaveBeenCalled();
        expect(getRoomIdForAlias.mock.calls).toEqual([[alias], [alias]]);
        act(() => renderer.unmount());
        queryClient.clear();
        return;
      }
      // The same entry can come back with its old history key (Back) or a new one (reopen).
      let release = () => {};
      getRoomIdForAlias.mockReturnValue(
        new Promise((resolve) => {
          release = () => resolve(nextAnswer);
        })
      );
      const state = { openedFrom: 'permalink' };
      await act(async () => {
        if (mode === 'Back') void navigate(-1);
        else void navigate(path, { state });
        await flush();
      });
      expect(location.pathname).toContain(encodeURIComponent(alias));
      expect(renderer.root.findAllByProps({ 'data-joined-id': first })).toHaveLength(0);
      expect(textOf(renderer.root)).not.toContain('First Wharf');
      expect(button('Join')).toBeUndefined();
      expect(getRoomIdForAlias).toHaveBeenCalledTimes(retryCount + 1);
      await act(async () => release());
      await waitForButton(renderer, 'Join');
      expect(textOf(renderer.root)).toContain('Next Wharf');
      expect(location).toMatchObject({
        search: '?threadId=%24root&focusEvent=1',
        hash: '#here',
        state: mode === 'Back' ? null : state,
      });
      await act(async () => button('Join')?.props.onClick());
      expect(mockClientState.joinRoom.mock.calls).toEqual([
        ...(mode === 'joined' ? [[first, { viaServers: firstAnswer.servers }]] : []),
        [next, { viaServers: nextAnswer.servers }],
      ]);
      expect(getRoomIdForAlias.mock.calls).toEqual([[alias], [alias], [alias]]);
      act(() => renderer.unmount());
      queryClient.clear();
    }
  );

  const inviteCases = [
    'unverified alias',
    'verified ID',
    'verified ID with null summary',
    'verified alias',
  ] as const;
  it.each(inviteCases)(
    'preserves invite controls only for a verified address: %s',
    async (type) => {
      signIn();
      const inviteState = new Map<string, { getContent: () => Record<string, unknown> }>([
        ['m.room.topic', { getContent: () => ({ topic: 'Harbor invite notes' }) }],
      ]);
      const invitedRoom = {
        roomId: '!invited-desk:example.org',
        name: 'Harbor invite',
        myUserId: '@alice:example.org',
        getMyMembership: () => KnownMembership.Invite,
        getCanonicalAlias: () => null,
        getAltAliases: () => ['#stale-alt:example.org'],
        isSpaceRoom: () => false,
        getLiveTimeline: () => ({
          getState: () => ({ getStateEvents: (type: string) => inviteState.get(type) }),
        }),
        getMxcAvatarUrl: () => null,
        getJoinedMemberCount: () => 0,
        getType: () => undefined,
        getJoinRule: () => JoinRule.Invite,
        getMember: (userId: string) =>
          userId === '@alice:example.org'
            ? { events: { member: { getSender: () => '@host:example.org' } } }
            : { name: 'Harbor Host' },
        on: vi.fn(),
        removeListener: vi.fn(),
      } as unknown as Room;
      mockClientState.rooms = [defaultRoom, invitedRoom];
      if (type === 'verified alias') {
        getRoomIdForAlias.mockResolvedValue({ room_id: invitedRoom.roomId });
      } else {
        getRoomIdForAlias.mockRejectedValue(new HTTPError('Directory rejected the request', 403));
      }
      const verifiedId = type === 'verified ID' || type === 'verified ID with null summary';
      if (type === 'verified ID with null summary') {
        mockClientState.getRoomSummary.mockResolvedValue(null);
      } else if (type === 'verified ID') {
        mockClientState.getRoomSummary.mockResolvedValue({
          room_id: '!mismatched:example.org',
          name: 'Wrong invite room',
        });
      } else {
        mockClientState.getRoomSummary.mockRejectedValue(new Error('M_FORBIDDEN'));
      }
      const address = verifiedId ? invitedRoom.roomId : '#stale-alt:example.org';
      const { renderer, queryClient } = await renderWithRoomRoute(
        `/home/${encodeURIComponent(address)}`
      );
      const buttonLabels = renderer.root.findAllByType('button').map((button) => textOf(button));
      if (type === 'unverified alias') {
        expect(buttonLabels).not.toContain('Join');
        expect(buttonLabels).not.toContain('Decline');
        expect(buttonLabels).toContain('Retry room info');
        expect(mockClientState.getRoomSummary).not.toHaveBeenCalled();
      } else {
        expect(buttonLabels).toContain('Join');
        expect(buttonLabels).toContain('Decline');
        expect(buttonLabels).not.toContain('Retry room info');
        expect(textOf(renderer.root)).not.toContain('Wrong invite room');
      }
      expect(getRoomIdForAlias.mock.calls).toEqual(verifiedId ? [] : [[address]]);
      act(() => renderer.unmount());
      queryClient.clear();
    }
  );

  describe('on a space room route whose space and room live on different servers', () => {
    const SPACE_ID = '!space:one.example';
    const ROOM_ID = '!room:two.example';
    const NESTED_ALIAS_ROUTE = '/%23space%3Aone.example/%23room%3Atwo.example';
    const directory: Record<string, { room_id: string; servers: string[] }> = {
      '#space:one.example': { room_id: SPACE_ID, servers: ['one.example'] },
      '#room:two.example': { room_id: ROOM_ID, servers: ['two.example'] },
    };
    const joinedSpace: RouteRoomFixture = {
      roomId: SPACE_ID,
      getMyMembership: () => KnownMembership.Join,
      getCanonicalAlias: () => null,
      getAltAliases: () => [],
      isSpaceRoom: () => true,
    };
    const answerDirectoryAndSummaries = () => {
      mockClientState.getRoomIdForAlias.mockImplementation(async (alias: string) => {
        const answer = directory[alias];
        if (!answer) throw new Error('M_NOT_FOUND');
        return answer;
      });
      mockClientState.getRoomSummary.mockImplementation(async (roomId: string) => ({
        room_id: roomId,
        name: roomId === SPACE_ID ? 'Harbor' : 'Field notes',
        join_rule: JoinRule.Public,
        num_joined_members: 4,
        ...(roomId === SPACE_ID ? { room_type: 'm.space' } : {}),
      }));
      mockClientState.joinRoom.mockImplementation(async (roomId: string) => ({ roomId }));
    };
    const clickJoin = async (renderer: ReactTestRenderer) => {
      const joinButton = await waitForButton(renderer, 'Join');
      await act(async () => {
        (joinButton.props.onClick as () => void)();
        await flush();
      });
    };

    it("asks for and joins an unjoined space through the space's servers, never the room's", async () => {
      signIn();
      answerDirectoryAndSummaries();

      const { renderer, queryClient } = await renderWithRoomRoute(NESTED_ALIAS_ROUTE);

      // The space's join page comes before the room's: only the space is asked about.
      expect(mockClientState.getRoomSummary.mock.calls).toEqual([[SPACE_ID, ['one.example']]]);

      await clickJoin(renderer);

      expect(mockClientState.joinRoom.mock.calls).toEqual([
        [SPACE_ID, { viaServers: ['one.example'] }],
      ]);

      act(() => renderer.unmount());
      queryClient.clear();
    });

    it('remembers the joined parent without replacing or looking up a failed child again', async () => {
      signIn();
      answerDirectoryAndSummaries();
      mockClientState.rooms = [defaultRoom, joinedSpace];
      const alias = '#room:two.example';
      const suffix = '?threadId=%24root#trail';
      const visible = `${NESTED_ALIAS_ROUTE}${suffix}`;
      const remembered = '/!space%3Aone.example/%23room%3Atwo.example?threadId=%24root';
      let available = false;
      getRoomIdForAlias.mockImplementation(async (address: string) => {
        if (address === alias && !available)
          throw new HTTPError('Directory rejected the request', 403);
        return directory[address];
      });
      function SpaceProbe({ place }: { place: 'global' | 'rail' }) {
        const { pathname, search, hash } = useLocation();
        return (
          <output
            data-place={place}
            data-space={useSelectedSpace()}
            data-path={`${pathname}${search}${hash}`}
          />
        );
      }
      const { renderer, queryClient } = await renderWithRoomRoute(
        visible,
        <SpaceProbe place="global" />,
        { rail: <SpaceProbe place="rail" /> }
      );
      expect(renderer.root.findAllByType('output').map(({ props }) => props)).toEqual([
        { 'data-place': 'global', 'data-space': SPACE_ID, 'data-path': visible },
        { 'data-place': 'rail', 'data-space': SPACE_ID, 'data-path': visible },
      ]);
      const retry = await waitForButton(renderer, 'Retry room info');
      expect(getRoomIdForAlias.mock.calls).toEqual([['#space:one.example'], [alias]]);
      expect(mockClientState.getRoomSummary).not.toHaveBeenCalled();
      expect(getActiveSession()?.lastKnownPath).toBe(remembered);
      available = true;
      await act(async () => retry?.props.onClick());
      await act(flush);
      await clickJoin(renderer);
      expect(getRoomIdForAlias.mock.calls).toEqual([['#space:one.example'], [alias], [alias]]);
      expect(mockClientState.getRoomSummary).toHaveBeenCalledExactlyOnceWith(ROOM_ID, [
        'two.example',
      ]);
      expect(mockClientState.joinRoom).toHaveBeenCalledExactlyOnceWith(ROOM_ID, {
        viaServers: ['two.example'],
      });
      expect(getActiveSession()?.lastKnownPath).toBe(remembered);
      expect(renderer.root.findAllByType('output').map(({ props }) => props['data-path'])).toEqual([
        visible,
        visible,
      ]);
      act(() => renderer.unmount());
      queryClient.clear();
    });

    it('remembers the joined child while a failed parent lookup and its Retry own the visit', async () => {
      signIn();
      answerDirectoryAndSummaries();
      const parentAlias = '#space:one.example';
      const childAlias = '#room:two.example';
      const search = '?threadId=%24root';
      const hash = '#trail';
      const remembered = `/%23space%3Aone.example/!room%3Atwo.example${search}`;
      const joinedChild = { ...defaultRoom, roomId: ROOM_ID, getCanonicalAlias: () => null };
      mockClientState.rooms = [joinedChild];
      let finishRetry!: (answer: { room_id: string; servers: string[] }) => void;
      const retryResponse = new Promise<{ room_id: string; servers: string[] }>((resolve) => {
        finishRetry = resolve;
      });
      getRoomIdForAlias
        .mockRejectedValueOnce(new HTTPError('Directory rejected the request', 403))
        .mockResolvedValueOnce(defined(directory[childAlias], 'child directory answer'))
        .mockReturnValueOnce(retryResponse);
      let location!: Location;
      function Probe() {
        location = useLocation();
        return null;
      }
      const { renderer, queryClient, store } = await renderWithRoomRoute(
        `${NESTED_ALIAS_ROUTE}${search}${hash}`,
        <Probe />
      );
      const visible = location;
      expect(visible).toMatchObject({ pathname: NESTED_ALIAS_ROUTE, search, hash });
      const retry = await waitForButton(renderer, 'Retry room info');
      expect(getRoomIdForAlias.mock.calls).toEqual([[parentAlias], [childAlias]]);
      expect(getActiveSession()?.lastKnownPath).toBe(remembered);

      await act(async () => (retry.props.onClick as () => void)());
      await act(async () => {
        const otherSpace = { ...joinedSpace, roomId: '!other:one.example' };
        mockClientState.rooms = [
          { ...otherSpace, getCanonicalAlias: () => parentAlias },
          { ...joinedChild, roomId: '!other:two.example', getCanonicalAlias: () => childAlias },
          joinedChild,
        ];
        store.set(allRoomsAtom, { type: 'PUT', roomId: otherSpace.roomId });
      });
      expect(location).toBe(visible);
      expect(getActiveSession()?.lastKnownPath).toBe(remembered);
      expect(mockClientState.getRoomSummary).not.toHaveBeenCalled();

      await act(async () =>
        finishRetry(defined(directory[parentAlias], 'parent directory answer'))
      );
      await clickJoin(renderer);
      expect(location).toBe(visible);
      expect(getActiveSession()?.lastKnownPath).toBe(remembered);
      expect(getRoomIdForAlias.mock.calls).toEqual([[parentAlias], [childAlias], [parentAlias]]);
      expect(mockClientState.getRoomSummary).toHaveBeenCalledExactlyOnceWith(SPACE_ID, [
        'one.example',
      ]);
      expect(mockClientState.joinRoom).toHaveBeenCalledExactlyOnceWith(SPACE_ID, {
        viaServers: ['one.example'],
      });
      act(() => renderer.unmount());
      queryClient.clear();
    });

    it("turns to the room's own servers when the space is joined while the route stays open", async () => {
      signIn();
      answerDirectoryAndSummaries();
      let location: Location | undefined;
      const Probe = () => {
        location = useLocation();
        return null;
      };

      const { renderer, queryClient, store } = await renderWithRoomRoute(
        NESTED_ALIAS_ROUTE,
        <Probe />
      );

      expect(mockClientState.getRoomSummary.mock.calls).toEqual([[SPACE_ID, ['one.example']]]);
      // The address names both by room ID and carries the servers of neither.
      expect(location?.pathname).toBe('/!space%3Aone.example/!room%3Atwo.example');
      expect(location?.search).toBe('');

      // The space is joined elsewhere (another device, or the first sync brings it): the same
      // mounted route goes on to the room's join page.
      mockClientState.getRoomSummary.mockClear();
      act(() => {
        mockClientState.rooms = [defaultRoom, joinedSpace];
        store.set(allRoomsAtom, { type: 'PUT', roomId: SPACE_ID });
      });
      await act(async () => {
        await flush();
      });

      expect(mockClientState.getRoomSummary.mock.calls).toEqual([[ROOM_ID, ['two.example']]]);
      expect(location?.search).toBe('');

      await clickJoin(renderer);

      expect(mockClientState.joinRoom.mock.calls).toEqual([
        [ROOM_ID, { viaServers: ['two.example'] }],
      ]);

      act(() => renderer.unmount());
      queryClient.clear();
    });

    it("asks for and joins an unjoined room of a joined space through the room's servers", async () => {
      signIn();
      answerDirectoryAndSummaries();
      mockClientState.rooms = [defaultRoom, joinedSpace];

      const { renderer, queryClient } = await renderWithRoomRoute(NESTED_ALIAS_ROUTE);

      expect(mockClientState.getRoomSummary.mock.calls).toEqual([[ROOM_ID, ['two.example']]]);

      await clickJoin(renderer);

      expect(mockClientState.joinRoom.mock.calls).toEqual([
        [ROOM_ID, { viaServers: ['two.example'] }],
      ]);

      act(() => renderer.unmount());
      queryClient.clear();
    });

    it("never lends the room's servers to an unjoined space named by its room ID", async () => {
      signIn();
      answerDirectoryAndSummaries();

      const { renderer, queryClient } = await renderWithRoomRoute(
        '/!space%3Aone.example/%23room%3Atwo.example'
      );

      expect(mockClientState.getRoomIdForAlias.mock.calls).toEqual([['#room:two.example']]);
      expect(mockClientState.getRoomSummary.mock.calls).toEqual([[SPACE_ID, undefined]]);

      await clickJoin(renderer);

      expect(mockClientState.joinRoom.mock.calls).toEqual([[SPACE_ID, { viaServers: undefined }]]);

      act(() => renderer.unmount());
      queryClient.clear();
    });
  });

  describe('a link in a message to a room listed by a space the account left', () => {
    const CHILD_ID = '!child:child.example';
    const LEFT_SPACE_ID = '!parent:parent.example';
    // The client keeps the space the account left, and with it the rooms the space lists.
    const leftSpace = {
      roomId: LEFT_SPACE_ID,
      name: 'Old fleet',
      getMyMembership: () => KnownMembership.Leave,
      getCanonicalAlias: () => null,
      getAltAliases: () => [],
      isSpaceRoom: () => true,
      getMember: () => null,
    } as unknown as Room;

    function MessageLink({ eventId }: { eventId?: string }) {
      const onClick = useMentionClickHandler(defaultRoom.roomId);
      return (
        <a
          href="#placeholder"
          data-mention-id={CHILD_ID}
          data-mention-event-id={eventId}
          data-mention-via="child.example"
          onClick={onClick}
        >
          Field notes
        </a>
      );
    }

    it.each([
      ['the room', undefined, '/home/!child%3Achild.example'],
      ['an event in it', '$evt', '/home/!child%3Achild.example/%24evt'],
    ])(
      "shows and joins the room for %s through the room's servers, never the left space",
      async (_target, eventId, pathname) => {
        signIn();
        mockClientState.rooms = [defaultRoom, leftSpace];
        mockClientState.getRoomSummary.mockImplementation(async (roomId: string) => ({
          room_id: roomId,
          name: roomId === CHILD_ID ? 'Field notes' : 'Old fleet',
          join_rule: JoinRule.Public,
          num_joined_members: 4,
          ...(roomId === LEFT_SPACE_ID ? { room_type: 'm.space' } : {}),
        }));
        mockClientState.joinRoom.mockImplementation(async (roomId: string) => ({ roomId }));
        let location: Location | undefined;
        const Probe = () => {
          location = useLocation();
          return null;
        };

        const { renderer, queryClient } = await renderWithRoomRoute(
          '/home/!room%3Aexample.org',
          <Probe />,
          {
            roomPage: <MessageLink eventId={eventId} />,
            prepare: (store) =>
              store.set(roomToParentsAtom, {
                type: 'INITIALIZE',
                roomToParents: new Map([[CHILD_ID, new Set([LEFT_SPACE_ID])]]),
                chatRooms: new Set<string>(),
              }),
          }
        );

        const link = renderer.root.findByType('a');
        const attributes = link.props as Record<string, string | undefined>;
        act(() => {
          (link.props.onClick as (event: unknown) => void)({
            currentTarget: {
              getAttribute: (name: string) => attributes[name] ?? null,
              getBoundingClientRect: () => ({}),
            },
            preventDefault: () => undefined,
          });
        });
        await act(async () => {
          await flush();
        });

        expect(location?.pathname).toBe(pathname);
        expect(location?.search).toBe('?viaServers=child.example');
        expect(mockClientState.getRoomSummary.mock.calls).toEqual([[CHILD_ID, ['child.example']]]);

        const joinButton = renderer.root
          .findAllByType('button')
          .find((button) => textOf(button) === 'Join');
        expect(joinButton).toBeDefined();
        await act(async () => {
          (joinButton?.props.onClick as () => void)?.();
          await flush();
        });

        expect(mockClientState.joinRoom.mock.calls).toEqual([
          [CHILD_ID, { viaServers: ['child.example'] }],
        ]);

        act(() => renderer.unmount());
        queryClient.clear();
      }
    );
  });

  it('does not let an abandoned alias lookup overwrite the active room routing servers', async () => {
    signIn();
    const SHARED_ROOM_ID = '!shared:good.example';
    let resolveSlow!: (value: { room_id: string; servers: string[] }) => void;
    mockClientState.getRoomIdForAlias.mockImplementation((alias: string) => {
      if (alias === '#slow:stale.example') {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve({ room_id: SHARED_ROOM_ID, servers: ['good.example'] });
    });
    mockClientState.getRoomSummary.mockImplementation(async (_roomId: string, via?: string[]) => {
      if (via?.includes('broken.example')) throw new Error('unreachable');
      return {
        room_id: SHARED_ROOM_ID,
        name: 'Field notes',
        join_rule: JoinRule.Public,
        num_joined_members: 4,
      };
    });
    mockClientState.joinRoom.mockResolvedValue({ roomId: SHARED_ROOM_ID });

    let navigate!: ReturnType<typeof useNavigate>;
    const Probe = () => {
      navigate = useNavigate();
      return null;
    };

    const { renderer, queryClient } = await renderWithRoomRoute(
      '/home/%23slow%3Astale.example',
      <Probe />
    );
    expect(mockClientState.getRoomIdForAlias).toHaveBeenCalledWith('#slow:stale.example');

    // Navigate to a second alias for the same room before the first lookup completes.
    await act(async () => {
      void navigate('/home/%23fast%3Agood.example');
      await flush();
    });
    await waitForButton(renderer, 'Join');
    expect(mockClientState.getRoomSummary.mock.calls).toEqual([[SHARED_ROOM_ID, ['good.example']]]);

    // The abandoned lookup answers late with an unreachable server.
    await act(async () => {
      resolveSlow({ room_id: SHARED_ROOM_ID, servers: ['broken.example'] });
      await flush();
    });

    expect(mockClientState.getRoomSummary.mock.calls).toEqual([[SHARED_ROOM_ID, ['good.example']]]);

    const joinButton = renderer.root
      .findAllByType('button')
      .find((button) => textOf(button) === 'Join');
    expect(joinButton).toBeDefined();
    await act(async () => {
      (joinButton?.props.onClick as () => void)?.();
      await flush();
    });

    expect(mockClientState.joinRoom.mock.calls).toEqual([
      [SHARED_ROOM_ID, { viaServers: ['good.example'] }],
    ]);

    act(() => renderer.unmount());
    queryClient.clear();
  });
});
