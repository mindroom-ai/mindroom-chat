import { resolveDestination } from '../destinations/destinationRegistry';
import { pendingRoomDestinationAtom } from '../navigation/destinationContext';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { KnownMembership, type MatrixClient, type Room } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useRoom } from '../matrix/hooks/useRoom';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { allRoomsAtom } from '../matrix/state/roomList';
import { DIRECT_ROOM_PATH, HOME_ROOM_PATH, ROOM_LINK_PATH, SPACE_PATH } from '../routes/paths';
import { getDirectRoomPath, getHomeRoomPath, withSearchParam } from '../routes/pathUtils';
import { ClientStartupProvider } from '../matrix/ClientStartupContext';
import { RoomRoute } from './RoomRoute';

vi.mock('../rooms/join/JoinBeforeNavigate', () => ({
  JoinBeforeNavigate: ({
    roomIdOrAlias,
    eventId,
    viaServers,
    redirectToCanonical,
  }: {
    roomIdOrAlias: string;
    eventId?: string;
    viaServers?: string[];
    redirectToCanonical?: boolean;
  }) => (
    <div
      data-join-before-navigate={roomIdOrAlias}
      data-join-event={eventId}
      data-join-via={viaServers}
      data-join-canonical={redirectToCanonical}
    />
  ),
}));

const ROOM_ID = '!room:example.org';
const ALIAS = '#lobby:example.org';

const makeRoom = (canonicalAlias?: string, membership = (): string => KnownMembership.Join): Room =>
  ({
    roomId: ROOM_ID,
    getMyMembership: membership,
    getCanonicalAlias: () => canonicalAlias ?? null,
    getAltAliases: () => [],
    isSpaceRoom: () => false,
  }) as unknown as Room;

const makeClient = (rooms: Room[], getRoomIdForAlias = vi.fn()): MatrixClient =>
  ({
    getRoom: (roomId: string) => rooms.find((room) => room.roomId === roomId) ?? null,
    getRooms: () => rooms,
    getRoomIdForAlias,
  }) as unknown as MatrixClient;

function ShownRoom() {
  return <div data-shown-room={useRoom().roomId} />;
}

function SpaceLanding() {
  return <div data-space-path={useLocation().pathname} />;
}

function RoomLinkLanding() {
  const { pathname, search, hash } = useLocation();
  return <div data-landed={`${pathname}${search}${hash}`} />;
}

const routeTree = (
  mx: MatrixClient,
  path: string,
  synced: boolean,
  store: ReturnType<typeof createStore>
) => (
  <JotaiProvider store={store}>
    <MatrixClientProvider value={mx}>
      <ClientStartupProvider hasCompletedInitialSync={synced}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route
              path={HOME_ROOM_PATH}
              element={
                <>
                  <RoomLinkLanding />
                  <RoomRoute>
                    <ShownRoom />
                  </RoomRoute>
                </>
              }
            />
            <Route path={DIRECT_ROOM_PATH} element={<RoomLinkLanding />} />
            <Route
              path={ROOM_LINK_PATH}
              element={
                <RoomRoute redirectToCanonical>
                  <ShownRoom />
                </RoomRoute>
              }
            />
            <Route path={SPACE_PATH} element={<SpaceLanding />} />
          </Routes>
        </MemoryRouter>
      </ClientStartupProvider>
    </MatrixClientProvider>
  </JotaiProvider>
);

const renderRoute = (
  mx: MatrixClient,
  path: string,
  { synced = true, store = createStore() } = {}
): ReactTestRenderer => {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(routeTree(mx, path, synced, store));
  });
  return renderer;
};

const joinOffers = (renderer: ReactTestRenderer) =>
  renderer.root
    .findAll((node) => node.props['data-join-before-navigate'] !== undefined)
    .map((node) => node.props['data-join-before-navigate']);

const shownRoom = (renderer: ReactTestRenderer) =>
  renderer.root.findAll((node) => node.props['data-shown-room'] !== undefined)[0]?.props[
    'data-shown-room'
  ];

describe('RoomRoute', () => {
  it('sends a joined space opened by a room address to its space page', () => {
    const space = { ...makeRoom(), isSpaceRoom: () => true } as unknown as Room;
    const renderer = renderRoute(makeClient([space]), `/home/${encodeURIComponent(ROOM_ID)}/`);
    expect(shownRoom(renderer)).toBeUndefined();
    expect(
      renderer.root.findAll((node) => node.props['data-space-path'] !== undefined)[0]?.props[
        'data-space-path'
      ]
    ).toMatch(new RegExp(`^/${encodeURIComponent(ROOM_ID)}/?$`));
  });

  it('opens a joined room from its known canonical alias', () => {
    const renderer = renderRoute(
      makeClient([makeRoom(ALIAS)]),
      `/home/${encodeURIComponent(ALIAS)}/`
    );
    expect(shownRoom(renderer)).toBe(ROOM_ID);
  });

  it('waits for the server to resolve an unknown alias, then opens the joined room', async () => {
    let resolveAlias!: (value: { room_id: string }) => void;
    const getRoomIdForAlias = vi.fn(
      () =>
        new Promise<{ room_id: string }>((resolve) => {
          resolveAlias = resolve;
        })
    );
    const store = createStore();
    const pending = { roomId: ROOM_ID, id: 'notes/panel' };
    store.set(pendingRoomDestinationAtom, pending);
    const renderer = renderRoute(
      makeClient([makeRoom()], getRoomIdForAlias),
      `/home/${encodeURIComponent(ALIAS)}/`,
      { store }
    );
    expect(getRoomIdForAlias).toHaveBeenCalledWith(ALIAS);
    expect(shownRoom(renderer)).toBeUndefined();
    expect(
      renderer.root.findAll((node) => node.props['data-join-before-navigate'] !== undefined)
    ).toHaveLength(0);

    await act(async () => {
      resolveAlias({ room_id: ROOM_ID });
    });
    expect(shownRoom(renderer)).toBe(ROOM_ID);
    // The destination Room (stubbed here) would take it; alias resolution must not drop it.
    expect(store.get(pendingRoomDestinationAtom)).toBe(pending);
  });

  it('binds a pending destination to the server-resolved room without changing its source', async () => {
    const store = createStore();
    const params = { room: ALIAS, thread: '$addressed' };
    const path = withSearchParam(getHomeRoomPath(ALIAS), { threadId: params.thread });
    const source = { roomId: '!origin:example.org', threadId: '$draft' };
    const destination = resolveDestination('room/dialog/invite', params);
    if (!destination.ok) throw new Error(destination.code);
    store.set(pendingRoomDestinationAtom, {
      path,
      roomId: ALIAS,
      threadId: params.thread,
      destination,
      request: { destination: destination.id, params, source },
    });
    await act(async () => {
      renderRoute(makeClient([makeRoom()], vi.fn(async () => ({ room_id: ROOM_ID }))), path, {
        store,
      });
    });
    expect(store.get(pendingRoomDestinationAtom)).toMatchObject({
      path,
      roomId: ROOM_ID,
      threadId: params.thread,
      destination: { params: { ...params, room: ROOM_ID } },
      request: { params: { ...params, room: ROOM_ID }, source },
    });
  });

  it('offers to join a room the user is not in', () => {
    const renderer = renderRoute(
      makeClient([]),
      `/home/${encodeURIComponent('!other:example.org')}/`
    );
    expect(
      renderer.root.findByProps({ 'data-join-before-navigate': '!other:example.org' })
    ).toBeDefined();
  });

  it('waits for the first sync before offering to join a room it does not know', () => {
    const renderer = renderRoute(
      makeClient([]),
      `/home/${encodeURIComponent('!other:example.org')}/`,
      { synced: false }
    );
    expect(joinOffers(renderer)).toEqual([]);
    expect(shownRoom(renderer)).toBeUndefined();
  });

  it('opens the room when the join lands, without carrying a panel request past the preview', () => {
    let membership: string = KnownMembership.Leave;
    const store = createStore();
    store.set(pendingRoomDestinationAtom, { roomId: ROOM_ID, id: 'notes/panel' });
    const renderer = renderRoute(
      makeClient([makeRoom(undefined, () => membership)]),
      `/home/${encodeURIComponent(ROOM_ID)}/`,
      { store }
    );
    expect(joinOffers(renderer)).toEqual([ROOM_ID]);
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();

    act(() => {
      membership = KnownMembership.Join;
      store.set(allRoomsAtom, { type: 'PUT', roomId: ROOM_ID });
    });
    expect(shownRoom(renderer)).toBe(ROOM_ID);
    expect(joinOffers(renderer)).toEqual([]);
  });

  it('keeps a room segment that is not valid percent-encoding instead of crashing', () => {
    const renderer = renderRoute(makeClient([]), '/home/%25zz/');
    expect(joinOffers(renderer)).toEqual(['%zz']);
  });

  // A `%` that is part of an ID stays: `%41` is no `A`, and a literal `%2F` is no `/`.
  it.each([
    ['!other:example.org', undefined],
    ['!room:example.org', '$event:example.org'],
    ['!sales%41:example.org', '$event%41'],
    ['!sales%2Feu:example.org', '$event%2Fx'],
    ['!sales/eu:example.org', '$event/x+y'],
  ])('offers to join the room %s at the event %s as its address names them', (room, event) => {
    const renderer = renderRoute(makeClient([]), getHomeRoomPath(room, event));
    const offer = renderer.root.findByProps({ 'data-join-before-navigate': room });
    expect(offer.props['data-join-event']).toBe(event);
  });
});

describe('/room links', () => {
  it.each([false, true])('opens a joined room at its canonical address (direct: %s)', (direct) => {
    const store = createStore();
    if (direct) store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([ROOM_ID]) });
    const event = '$event/x';
    const suffix = '?threadId=%24thread&focusEvent=1&via=relay.example&via=backup.example#focus';
    const path = `/room/${encodeURIComponent(ROOM_ID)}/${encodeURIComponent(event)}${suffix}`;
    const renderer = renderRoute(makeClient([makeRoom()]), path, { store });
    const target = direct ? getDirectRoomPath(ROOM_ID, event) : getHomeRoomPath(ROOM_ID, event);
    expect(renderer.root.findByProps({ 'data-landed': `${target}${suffix}` })).toBeDefined();
  });

  it('passes repeated permalink via servers and legacy viaServers to the join preview', () => {
    const renderer = renderRoute(
      makeClient([]),
      `/room/${ROOM_ID}?via=relay.example&via=backup.example&viaServers=one.example,two.example`
    );
    const offer = renderer.root.findByProps({ 'data-join-before-navigate': ROOM_ID });
    expect(offer.props['data-join-via']).toEqual([
      'relay.example',
      'backup.example',
      'one.example',
      'two.example',
    ]);
    expect(offer.props['data-join-canonical']).toBe(true);
  });

  it('shows the room preview after sync and still opens a room that arrives later', () => {
    const rooms: Room[] = [];
    const mx = makeClient(rooms);
    const store = createStore();
    const path = `/room/${ROOM_ID}`;
    const renderer = renderRoute(mx, path, { synced: false, store });
    expect(joinOffers(renderer)).toEqual([]);

    act(() => renderer.update(routeTree(mx, path, true, store)));
    expect(joinOffers(renderer)).toEqual([ROOM_ID]);

    act(() => {
      rooms.push(makeRoom());
      store.set(allRoomsAtom, { type: 'PUT', roomId: ROOM_ID });
    });
    expect(renderer.root.findByProps({ 'data-landed': getHomeRoomPath(ROOM_ID) })).toBeDefined();
    expect(shownRoom(renderer)).toBe(ROOM_ID);
  });
});
