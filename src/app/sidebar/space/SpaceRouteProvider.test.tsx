import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { KnownMembership, type MatrixClient, type Room } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { useSpace } from '../../matrix/hooks/useSpace';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { HOME_PATH, HOME_ROOM_PATH, SPACE_PATH, SPACE_ROOM_PATH } from '../../routes/paths';
import { getHomeRoomPath, getSpaceRoomPath } from '../../routes/pathUtils';
import { ClientStartupProvider } from '../../matrix/ClientStartupContext';
import { RoomRouteVisitContext, type RouteAlias } from '../../navigation/roomAliasVisit';
import { SpaceRouteProvider } from './Space';

vi.mock('../../rooms/join/JoinBeforeNavigate', () => ({
  JoinBeforeNavigate: ({ roomIdOrAlias }: { roomIdOrAlias: string }) => (
    <div data-join-before-navigate={roomIdOrAlias} />
  ),
}));
vi.mock('../../ui/page/Page', () => ({}));
vi.mock('../../ui/page/PageScroll', () => ({}));
vi.mock('../../ui/nav/NavItem', () => ({}));
vi.mock('../../ui/nav/NavCategoryHeader', () => ({}));
vi.mock('../room-nav/RoomNavCategoryButton', () => ({}));
vi.mock('../room-nav/RoomNavItem', () => ({}));
vi.mock('../threads/LiveThreadsDock', () => ({ LiveThreadsDock: () => null }));
vi.mock('../../notifications/MarkRoomsReadMenuItem', () => ({}));

const SPACE_ID = '!space:example.org';
const ALIAS = '#team:example.org';

const makeSpace = (
  canonicalAlias?: string,
  membership = (): string => KnownMembership.Join
): Room =>
  ({
    roomId: SPACE_ID,
    getMyMembership: membership,
    isSpaceRoom: () => true,
    getCanonicalAlias: () => canonicalAlias ?? null,
    getAltAliases: () => [],
  }) as unknown as Room;

const makeClient = (rooms: Room[]): MatrixClient =>
  ({
    getRoom: (roomId: string) => rooms.find((room) => room.roomId === roomId) ?? null,
    getRooms: () => rooms,
  }) as unknown as MatrixClient;

function ShownSpace() {
  return <div data-shown-space={useSpace().roomId} />;
}

function Landed() {
  return <div data-landed={useLocation().pathname} />;
}

const renderRoute = (
  mx: MatrixClient,
  path: string,
  { synced = true, store = createStore(), routeAlias = undefined as RouteAlias | undefined } = {}
): ReactTestRenderer => {
  const queryClient = new QueryClient();
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={store}>
          <MatrixClientProvider value={mx}>
            <ClientStartupProvider hasCompletedInitialSync={synced}>
              <RoomRouteVisitContext
                value={
                  routeAlias
                    ? {
                        aliases: new Map([[ALIAS, routeAlias]]),
                        settlingAlias: false,
                        joined: vi.fn(),
                        cancelJoin: vi.fn(),
                      }
                    : null
                }
              >
                <MemoryRouter initialEntries={[path]}>
                  <Routes>
                    <Route path={HOME_PATH} element={<Landed />} />
                    <Route path={HOME_ROOM_PATH} element={<Landed />} />
                    <Route
                      path={SPACE_PATH}
                      element={
                        <SpaceRouteProvider>
                          <ShownSpace />
                        </SpaceRouteProvider>
                      }
                    >
                      <Route path={SPACE_ROOM_PATH} element={null} />
                    </Route>
                  </Routes>
                </MemoryRouter>
              </RoomRouteVisitContext>
            </ClientStartupProvider>
          </MatrixClientProvider>
        </JotaiProvider>
      </QueryClientProvider>
    );
  });
  return renderer;
};

const joinOffers = (renderer: ReactTestRenderer) =>
  renderer.root
    .findAll((node) => node.props['data-join-before-navigate'] !== undefined)
    .map((node) => node.props['data-join-before-navigate']);

const shownSpace = (renderer: ReactTestRenderer) =>
  renderer.root.findAll((node) => node.props['data-shown-space'] !== undefined)[0]?.props[
    'data-shown-space'
  ];

describe('SpaceRouteProvider', () => {
  it.each(['joined cache', 'directory'] as const)(
    'opens the joined space from the shell’s %s answer',
    (source) => {
      const directory =
        source === 'directory'
          ? {
              data: { answer: { room_id: SPACE_ID, servers: [] } },
              isPaused: false,
              refetch: vi.fn(),
            }
          : undefined;
      const renderer = renderRoute(makeClient([makeSpace()]), `/${encodeURIComponent(ALIAS)}/`, {
        routeAlias: { roomId: SPACE_ID, directory },
      });
      expect(shownSpace(renderer)).toBe(SPACE_ID);
    }
  );

  it('offers to join a space the user is not in', () => {
    const renderer = renderRoute(makeClient([]), `/${encodeURIComponent('!other:example.org')}/`);
    expect(
      renderer.root.findByProps({ 'data-join-before-navigate': '!other:example.org' })
    ).toBeDefined();
  });

  it('opens the space as soon as the join lands, without another click', () => {
    let membership: string = KnownMembership.Leave;
    const store = createStore();
    const renderer = renderRoute(
      makeClient([makeSpace(undefined, () => membership)]),
      `/${encodeURIComponent(SPACE_ID)}/`,
      { store }
    );
    expect(joinOffers(renderer)).toEqual([SPACE_ID]);

    act(() => {
      membership = KnownMembership.Join;
      store.set(allRoomsAtom, { type: 'PUT', roomId: SPACE_ID });
    });
    expect(shownSpace(renderer)).toBe(SPACE_ID);
  });

  it('waits for the first sync before offering to join a space it does not know', () => {
    const renderer = renderRoute(makeClient([]), `/${encodeURIComponent('!other:example.org')}/`, {
      synced: false,
    });
    expect(joinOffers(renderer)).toEqual([]);
  });

  it.each(['/not-a-space/', '/not-a-space/not-a-room'])('sends %s straight to Home', (path) => {
    const renderer = renderRoute(makeClient([]), path);
    expect(renderer.root.findByProps({ 'data-landed': HOME_PATH })).toBeDefined();
    expect(joinOffers(renderer)).toEqual([]);
  });

  it('keeps a space segment that is not valid percent-encoding instead of crashing', () => {
    const renderer = renderRoute(makeClient([]), '/!%25zz/');
    expect(joinOffers(renderer)).toEqual(['!%zz']);
  });

  // A `%` that is part of an ID stays: `%41` is no `A`, and a literal `%2F` is no `/`.
  it.each([
    '!other:example.org',
    '!sales%41:example.org',
    '!sales%2Feu:example.org',
    '!sales/eu:example.org',
  ])('offers to join the space %s as its address names it', (space) => {
    const renderer = renderRoute(makeClient([]), `/${encodeURIComponent(space)}/`);
    expect(joinOffers(renderer)).toEqual([space]);
  });

  it.each([
    ['!sales%41:example.org', '$event%41'],
    ['!sales%2Feu:example.org', '$event%2Fx'],
    ['!sales/eu:example.org', '$event/x+y'],
    ['!room:example.org', '$event:example.org'],
  ])('sends the room link %s at the event %s to its room route', (room, event) => {
    const renderer = renderRoute(makeClient([]), getSpaceRoomPath(room, event));
    expect(
      renderer.root.findByProps({ 'data-landed': getHomeRoomPath(room, event) })
    ).toBeDefined();
  });
});
