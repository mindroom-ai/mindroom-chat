// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, useState } from 'react';
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom';
import { createRoot, type Root } from 'react-dom/client';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClientEvent,
  KnownMembership,
  MatrixError,
  RoomEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { createStore, Provider } from 'jotai';
import { LeaveRoomPrompt } from './LeaveRoomPrompt';
import { ForgetRoomNotice, forgetRoomIssueAtom } from './ForgetRoomNotice';
import { archivedRoomsAtom } from '../matrix/state/archivedRooms';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { replacedRoomsAtom } from '../matrix/state/replacedRooms';
import { allRoomsAtom } from '../matrix/state/roomList';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { ClientStartupProvider } from '../matrix/ClientStartupContext';
import { useRoom } from '../matrix/hooks/useRoom';
import { pendingRoomExitAtom } from '../navigation/useRoomExit';
import { useRoomRouteParams } from '../navigation/useRoomRouteParams';
import { RoomRouteVisitContext, type RouteAlias } from '../navigation/roomAliasVisit';
import { RoomRoute } from '../room/RoomRoute';
import { SpaceRouteProvider } from '../sidebar/space/Space';
import { makeNavToActivePathAtom } from '../routes/navToActivePath';
import { getHomeRoomPath, getSpacePath, getSpaceRoomPath } from '../routes/pathUtils';
import {
  ACTIVITY_ROOM_PATH,
  DIRECT_ROOM_PATH,
  HOME_ROOM_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  THREADS_ROOM_PATH,
} from '../routes/paths';
import { NavToActivePathProvider } from '../routes/useNavToActivePath';
import { useNavToActivePathMapper } from '../routes/useNavToActivePathMapper';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { activeCallAtom, type ActiveCall } from '../calls/callStore';
import { drawerNoticeSlotAtom } from '../ui/noticeSlots';

const SPACE = '!s:test';
const leave = vi.fn();
const forget = vi.fn();
const roomNames = new Map<string, string>();
const getRoom = (roomId: string) => ({
  roomId,
  getMyMembership: () => 'join',
  name: roomNames.get(roomId),
  isSpaceRoom: () => roomId === SPACE,
});
const makeClient = () => {
  const events = new EventEmitter();
  return {
    leave,
    forget: async (roomId: string) => {
      await forget(roomId);
      events.emit(ClientEvent.DeleteRoom, roomId);
    },
    getRoom: (roomId: string): ReturnType<typeof getRoom> | null => getRoom(roomId),
    getRooms: vi.fn(() => [getRoom('!r:test')]),
    events,
    on: events.on.bind(events),
    removeListener: events.removeListener.bind(events),
  };
};
let client: ReturnType<typeof makeClient>;
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
describe('LeaveRoomPrompt', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    client = makeClient();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
      new DOMRect(),
    ] as unknown as DOMRectList);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    leave.mockReset();
    forget.mockReset();
    roomNames.clear();
    vi.restoreAllMocks();
  });

  const show = (store = createStore(), roomId = '!r:test') => {
    const onLeft = vi.fn();
    const requestClose = vi.fn();
    act(() =>
      root.render(
        <Provider store={store}>
          <LeaveRoomPrompt roomId={roomId} onLeft={onLeft} requestClose={requestClose} />
        </Provider>
      )
    );
    const leaveButton = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Leave'
    );
    return { onLeft, requestClose, leaveButton: leaveButton! };
  };

  it('leaves the room and reports it once the server confirmed', async () => {
    leave.mockResolvedValue({});
    const { onLeft, leaveButton } = show();
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Leave this room for your account only.'
    );

    await act(async () => leaveButton.click());

    expect(leave).toHaveBeenCalledWith('!r:test');
    expect(onLeft).toHaveBeenCalledOnce();
  });

  it.each([
    ['active, sync unmounted the dialog', '/home/!r:test/', 'none', '/home/', 'REPLACE'],
    ['inactive sidebar row on the phone list', '/home/', 'none', '/home/', 'POP'],
    [
      'user opened another room while leaving',
      '/home/!r:test/',
      'navigate',
      '/direct/!other%3Atest/',
      'PUSH',
    ],
    ['account cleanup cancelled the exit', '/home/!r:test/', 'reset', '/home/!r:test/', 'POP'],
  ])('%s', async (_case, initialPath, interruption, path, historyAction) => {
    const store = createStore();
    const remembered = makeNavToActivePathAtom('@exit:test');
    const departed = { pathname: '/direct/!r%3Atest/', search: '?threadId=%24old', hash: '' };
    const other = { pathname: '/home/!other%3Atest/', search: '', hash: '' };
    const newerDirect = { ...other, pathname: '/direct/!other%3Atest/' };
    const alias = { pathname: '/!s%3Atest/%23project%3Atest/', search: '', hash: '' };
    const room = { ...getRoom('!r:test'), getCanonicalAlias: () => '#project:test' };
    const getCachedRoom = vi
      .spyOn(client, 'getRoom')
      .mockImplementation((id) => (id === room.roomId ? room : getRoom(id)));
    client.getRooms.mockReturnValue([room]);
    store.set(remembered, { type: 'PUT', navId: 'direct', path: departed });
    store.set(remembered, { type: 'PUT', navId: 'home', path: other });
    store.set(remembered, { type: 'PUT', navId: SPACE, path: alias });
    let finish = () => {};
    const response = new Promise<object>((resolve) => {
      finish = () => resolve({});
    });
    leave.mockReturnValue(response);
    let syncLeave = () => {};
    function RoomPage() {
      const [joined, setJoined] = useState(true);
      syncLeave = () => setJoined(false);
      return (
        <>
          {joined && <LeaveRoomPrompt roomId="!r:test" onLeft={vi.fn()} requestClose={vi.fn()} />}
          <Outlet />
        </>
      );
    }
    const router = createMemoryRouter(
      [
        {
          path: '/:section/',
          Component: RoomPage,
          children: [{ path: ':roomIdOrAlias', element: <p>Room page</p> }],
        },
      ],
      { initialEntries: [initialPath] }
    );
    act(() =>
      root.render(
        <Provider store={store}>
          <NavToActivePathProvider value={remembered}>
            <RouterProvider router={router} />
          </NavToActivePathProvider>
        </Provider>
      )
    );
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    act(syncLeave);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    getCachedRoom.mockRestore();
    client.getRooms.mockReturnValue([]);
    if (interruption === 'navigate') {
      await act(() => router.navigate(newerDirect.pathname));
      store.set(remembered, { type: 'PUT', navId: 'direct', path: newerDirect });
    }
    if (interruption === 'reset') {
      markClientDeactivated(client as unknown as MatrixClient);
      act(() => store.set(pendingRoomExitAtom, undefined));
    }
    await act(() => {
      finish();
      return response.then(() => undefined);
    });
    expect(router.state.location.pathname).toBe(path);
    expect(router.state.historyAction).toBe(historyAction);
    expect(store.get(remembered).get('direct')).toEqual(
      interruption === 'reset' ? departed : interruption === 'navigate' ? newerDirect : undefined
    );
    expect(store.get(remembered).get('home')).toEqual(other);
    expect(store.get(remembered).get(SPACE)).toEqual(interruption === 'reset' ? alias : undefined);
  });

  it.each([
    ['/home/', 'ordinary', HOME_ROOM_PATH, true],
    ['/home/', 'direct', HOME_ROOM_PATH, false],
    ['/home/', 'archived', HOME_ROOM_PATH, false],
    ['/home/', 'replaced', HOME_ROOM_PATH, false],
    [`/${SPACE}/`, 'ordinary', SPACE_ROOM_PATH, true],
    [`/${SPACE}/`, 'direct', SPACE_ROOM_PATH, false],
    [`/${SPACE}/`, 'joined subspace', SPACE_ROOM_PATH, true],
    [`/${SPACE}/`, 'cached left subspace', SPACE_ROOM_PATH, false],
    ['/direct/', 'direct', DIRECT_ROOM_PATH, true],
    ['/direct/', 'ordinary', DIRECT_ROOM_PATH, false],
    ['/threads/', 'ordinary', THREADS_ROOM_PATH, false],
    ['/activity/', 'ordinary', ACTIVITY_ROOM_PATH, false],
  ] as const)('leaves %s with a %s parent', async (section, kind, pattern, opensParent) => {
    const store = createStore();
    const parent = '!parent:test';
    const elsewhere = '!elsewhere:test';
    const subspace = '!nested-space:test';
    const inSpace = pattern === SPACE_ROOM_PATH;
    const nested = kind === 'cached left subspace' || kind === 'joined subspace';
    const joined = ['!r:test', parent, elsewhere, SPACE];
    if (nested) {
      const membership = kind === 'joined subspace' ? 'join' : 'leave';
      if (membership === 'join') joined.push(subspace);
      vi.spyOn(client, 'getRoom').mockImplementation((id) =>
        id === subspace
          ? { ...getRoom(id), isSpaceRoom: () => true, getMyMembership: () => membership }
          : getRoom(id)
      );
    }
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: joined });
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map([
        ['!r:test', new Set(inSpace ? [parent, elsewhere, SPACE] : [parent])],
        [parent, new Set([nested ? subspace : SPACE])],
        [subspace, new Set([SPACE])],
      ]),
    });
    if (kind === 'direct') {
      store.set(mDirectAtom, {
        type: 'INITIALIZE',
        rooms: new Set(pattern === DIRECT_ROOM_PATH ? ['!r:test', parent] : [parent]),
      });
    }
    const hasEvent = pattern === THREADS_ROOM_PATH || pattern === ACTIVITY_ROOM_PATH;
    const router = createMemoryRouter(
      [
        {
          path: inSpace ? SPACE_PATH : section,
          children: [
            {
              path: pattern,
              element: <LeaveRoomPrompt roomId="!r:test" onLeft={vi.fn()} requestClose={vi.fn()} />,
            },
          ],
        },
      ],
      { initialEntries: [`${section}!r:test/${hasEvent ? '$event:test/' : ''}`] }
    );
    leave.mockResolvedValue({});
    act(() =>
      root.render(
        <Provider store={store}>
          <RouterProvider router={router} />
        </Provider>
      )
    );
    expect(screen.getByText(/that listing stays in place/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
      if (kind === 'archived') store.set(archivedRoomsAtom, new Set([parent]));
      if (kind === 'replaced') store.set(replacedRoomsAtom, new Set([parent]));
    });
    expect(decodeURIComponent(router.state.location.pathname).replace(/\/$/, '')).toBe(
      opensParent ? `${section}${parent}` : section.slice(0, -1)
    );
    expect(router.state.historyAction).toBe('REPLACE');
  });

  it.each([
    ['home', 'header'],
    ['home', 'sidebar'],
    ['space', 'sidebar'],
  ] as const)('leaves a directory-only alias from the %s %s on a phone', async (scope, source) => {
    const child = '!r:test';
    const other = '!other:test';
    const alias = '#directory:test';
    const spaceAlias = '#directory-space:test';
    const inSpace = scope === 'space';
    const path = inSpace ? getSpaceRoomPath(spaceAlias, alias) : getHomeRoomPath(alias);
    const navId = inSpace ? SPACE : 'home';
    const remembered = makeNavToActivePathAtom('@directory:test');
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [child, other, SPACE] });
    const answer = (roomId: string): RouteAlias => ({
      roomId,
      directory: {
        data: { answer: { room_id: roomId, servers: [] } },
        isPaused: false,
        refetch: vi.fn(),
      },
    });
    leave.mockResolvedValue({});

    function LeaveFrom({ roomId, label }: { roomId: string; label: string }) {
      const [open, setOpen] = useState(false);
      return open ? (
        <LeaveRoomPrompt roomId={roomId} onLeft={() => setOpen(false)} requestClose={vi.fn()} />
      ) : (
        <button type="button" onClick={() => setOpen(true)}>
          {label}
        </button>
      );
    }
    function Section() {
      useNavToActivePathMapper(navId, true);
      return (
        <>
          <LeaveFrom roomId={other} label="Other row" />
          {source === 'sidebar' && <LeaveFrom roomId={child} label="Current room" />}
          <Outlet />
        </>
      );
    }
    function DisplayedRoom() {
      const { roomId } = useRoom();
      return (
        <p>
          Viewing {roomId}
          {source === 'header' && <LeaveFrom roomId={roomId} label="Current room" />}
        </p>
      );
    }
    const router = createMemoryRouter(
      [
        {
          path: inSpace ? SPACE_PATH : '/home/',
          element: inSpace ? (
            <SpaceRouteProvider>
              <Section />
            </SpaceRouteProvider>
          ) : (
            <Section />
          ),
          children: [
            {
              path: inSpace ? SPACE_ROOM_PATH : HOME_ROOM_PATH,
              element: (
                <RoomRoute>
                  <DisplayedRoom />
                </RoomRoute>
              ),
            },
          ],
        },
      ],
      { initialEntries: [path] }
    );
    await act(async () =>
      root.render(
        <RoomRouteVisitContext
          value={{
            aliases: new Map([
              [alias, answer(child)],
              [spaceAlias, answer(SPACE)],
            ]),
            settlingAlias: false,
            joined: vi.fn(),
            cancelJoin: vi.fn(),
          }}
        >
          <Provider store={store}>
            <ClientStartupProvider hasCompletedInitialSync>
              <ScreenSizeProvider value={ScreenSize.Mobile}>
                <NavToActivePathProvider value={remembered}>
                  <RouterProvider router={router} />
                </NavToActivePathProvider>
              </ScreenSizeProvider>
            </ClientStartupProvider>
          </Provider>
        </RoomRouteVisitContext>
      )
    );
    expect(await screen.findByText(`Viewing ${child}`, { exact: false })).toBeTruthy();
    expect(router.state.location.pathname).toBe(path);
    expect(store.get(remembered).get(navId)?.pathname).toBe(path);
    fireEvent.click(screen.getByRole('button', { name: 'Other row' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Leave' })));
    expect(router.state.location.pathname).toBe(path);
    expect(store.get(remembered).get(navId)?.pathname).toBe(path);

    fireEvent.click(screen.getByRole('button', { name: 'Current room' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Leave' })));
    expect(router.state.location.pathname).toBe(inSpace ? getSpacePath(SPACE) : '/home/');
    expect(router.state.historyAction).toBe('REPLACE');
    expect(store.get(remembered).has(navId)).toBe(false);
    expect(leave.mock.calls).toEqual([[other], [child]]);
  });

  it("ends this device's call in the room before leaving it, so its membership is withdrawn", async () => {
    const steps: string[] = [];
    const store = createStore();
    store.set(activeCallAtom, {
      kind: 'room',
      call: {
        room: { roomId: '!r:test' },
        leave: vi.fn(async () => {
          steps.push('call left');
        }),
      },
    } as unknown as ActiveCall);
    leave.mockImplementation(async () => {
      steps.push('room left');
      return {};
    });
    const { onLeft, leaveButton } = show(store);

    await act(async () => leaveButton.click());

    expect(steps).toEqual(['call left', 'room left']);
    expect(store.get(activeCallAtom)).toBeUndefined();
    expect(onLeft).toHaveBeenCalledOnce();
  });

  it('leaves without forgetting unless asked, and forgets after leaving when asked', async () => {
    leave.mockResolvedValue({});
    forget.mockResolvedValue({});
    const first = show();
    await act(async () => first.leaveButton.click());
    expect(forget).not.toHaveBeenCalled();

    act(() => root.render(<span />));
    const second = show();
    act(() =>
      document.querySelector<HTMLButtonElement>('[aria-label="Forget this room"]')?.click()
    );
    await act(async () => screen.getByRole('button', { name: 'Leave and forget' }).click());

    expect(forget).toHaveBeenCalledWith('!r:test');
    expect(second.onLeft).toHaveBeenCalledOnce();
  });

  it.each(['on the preview', 'after opening another room', 'while opening another room'])(
    'retries a failed optional Forget from the shell %s',
    async (visit) => {
      const child = '!r:test';
      const parent = '!parent:test';
      const other = '!other:test';
      const childPath = getHomeRoomPath(child);
      const otherPath = getHomeRoomPath(other);
      const parentPath = getHomeRoomPath(parent);
      const store = createStore();
      const remembered = makeNavToActivePathAtom('@retry:test');
      const cover = document.createElement('div');
      store.set(drawerNoticeSlotAtom, cover);
      store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [child, parent, other] });
      store.set(roomToParentsAtom, {
        type: 'INITIALIZE',
        roomToParents: new Map([[child, new Set([parent])]]),
      });
      let left = false;
      let cached = true;
      vi.spyOn(client, 'getRoom').mockImplementation((id) => {
        if (id !== child) return getRoom(id);
        return cached ? { ...getRoom(id), getMyMembership: () => (left ? 'leave' : 'join') } : null;
      });
      leave.mockImplementation(async () => {
        left = true;
        store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [parent, other] });
        return {};
      });
      let finishRetry!: () => void;
      forget.mockRejectedValueOnce(new Error('Forget failed')).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishRetry = () => {
              cached = false;
              resolve();
            };
          })
      );
      function Home() {
        useNavToActivePathMapper('home', true);
        return <Outlet />;
      }
      function Child() {
        const [dialog, setDialog] = useState(!left);
        return dialog ? (
          <LeaveRoomPrompt roomId={child} onLeft={() => setDialog(false)} requestClose={vi.fn()} />
        ) : (
          <p>Child preview</p>
        );
      }
      function HomeRoom() {
        const { roomIdOrAlias } = useRoomRouteParams();
        if (roomIdOrAlias === child) return <Child />;
        if (roomIdOrAlias === parent) return <Link to={childPath}>Retained child listing</Link>;
        return <p>Other room</p>;
      }
      const router = createMemoryRouter(
        [
          {
            element: (
              <>
                <Outlet />
                <ForgetRoomNotice />
              </>
            ),
            children: [
              {
                path: '/home/',
                element: <Home />,
                children: [{ path: HOME_ROOM_PATH, element: <HomeRoom /> }],
              },
            ],
          },
        ],
        { initialEntries: [childPath] }
      );
      act(() =>
        root.render(
          <Provider store={store}>
            <ScreenSizeProvider value={ScreenSize.Mobile}>
              <NavToActivePathProvider value={remembered}>
                <RouterProvider router={router} />
              </NavToActivePathProvider>
            </ScreenSizeProvider>
          </Provider>
        )
      );
      fireEvent.click(screen.getByRole('switch', { name: 'Forget this room' }));
      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Leave and forget' }))
      );
      const retry = within(cover).getByRole('button', { name: 'Retry forget' });
      await act(async () =>
        fireEvent.click(screen.getByRole('link', { name: 'Retained child listing' }))
      );
      expect(screen.getByText('Child preview')).toBeTruthy();
      expect(store.get(remembered).get('home')?.pathname).toBe(childPath);
      store.set(remembered, {
        type: 'PUT',
        navId: 'activity',
        path: { pathname: `/activity/${child}/`, search: '', hash: '' },
      });
      if (visit === 'after opening another room') await act(() => router.navigate(otherPath));
      if (visit === 'on the preview') {
        act(() =>
          store.set(pendingRoomExitAtom, {
            client: client as unknown as MatrixClient,
            key: router.state.location.key,
            roomId: child,
            preview: true,
          })
        );
        expect(retry).toHaveProperty('disabled', true);
        expect(within(cover).getByRole('button', { name: 'Close' })).toHaveProperty(
          'disabled',
          false
        );
        act(() => store.set(pendingRoomExitAtom, undefined));
      }
      fireEvent.click(retry);
      expect(store.get(pendingRoomExitAtom)?.preview).toBe(
        visit === 'after opening another room' ? undefined : true
      );
      if (visit === 'while opening another room') await act(() => router.navigate(otherPath));
      await act(async () => finishRetry());
      const destination = visit === 'on the preview' ? parentPath : otherPath;
      expect(router.state.location.pathname).toBe(destination);
      expect(router.state.historyAction).toBe(visit === 'on the preview' ? 'REPLACE' : 'PUSH');
      expect(store.get(remembered).get('home')?.pathname).toBe(destination);
      expect(store.get(remembered).has('activity')).toBe(false);
      expect(store.get(pendingRoomExitAtom)).toBeUndefined();
      expect(within(cover).queryByRole('alert')).toBeNull();
      expect(leave).toHaveBeenCalledExactlyOnceWith(child);
      expect(forget.mock.calls).toEqual([[child], [child]]);
    }
  );

  it('keeps sequential Forget failures actionable in the phone cover and retries their exact rooms', async () => {
    const store = createStore();
    leave.mockResolvedValue({});
    const first = '!r:test';
    const second = '!notes:test';
    roomNames.set(first, 'Planning \u202Enotes');
    roomNames.set(second, second);
    let finishRetry!: () => void;
    forget
      .mockRejectedValueOnce(new Error('First forget failed'))
      .mockRejectedValueOnce(new Error('Second forget failed'))
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishRetry = resolve;
        })
      )
      .mockResolvedValue({});
    for (const roomId of [first, second]) {
      const { onLeft } = show(store, roomId);
      fireEvent.click(screen.getByRole('switch', { name: 'Forget this room' }));
      await act(async () => screen.getByRole('button', { name: 'Leave and forget' }).click());
      expect(onLeft).toHaveBeenCalledOnce();
      act(() => root.render(null));
    }

    const cover = document.createElement('div');
    store.set(drawerNoticeSlotAtom, cover);
    act(() =>
      root.render(
        <Provider store={store}>
          <ForgetRoomNotice />
        </Provider>
      )
    );
    const alert = () => within(cover).getByRole('alert');
    const retry = () => within(cover).getByRole('button', { name: 'Retry forget' });
    expect(alert().textContent).toContain('First forget failed');
    expect(alert().querySelector('bdi')?.textContent).toBe('Planning <U+202E>notes');
    fireEvent.click(retry());
    expect(retry()).toHaveProperty('disabled', true);
    expect(alert().textContent).toContain('First forget failed');
    expect(forget.mock.calls).toEqual([[first], [second], [first]]);

    await act(async () => finishRetry());
    expect(alert().textContent).toContain('Second forget failed');
    expect(alert().textContent).not.toContain(second);
    await act(async () => fireEvent.click(retry()));
    expect(leave.mock.calls).toEqual([[first], [second]]);
    expect(forget.mock.calls).toEqual([[first], [second], [first], [second]]);
    expect(within(cover).queryByRole('alert')).toBeNull();
  });

  it('drops only the obsolete Forget issue when its room is rejoined', () => {
    const store = createStore();
    const target = getRoom('!r:test');
    const issue = { client: client as unknown as MatrixClient, error: new Error('Forget failed') };
    const other = '!other:test';
    store.set(
      forgetRoomIssueAtom,
      new Map([
        [target.roomId, issue],
        [other, issue],
      ])
    );
    act(() =>
      root.render(
        <Provider store={store}>
          <ForgetRoomNotice />
        </Provider>
      )
    );
    act(() => {
      client.events.emit(RoomEvent.MyMembership, target, KnownMembership.Invite);
    });
    expect(store.get(forgetRoomIssueAtom).has(target.roomId)).toBe(true);
    act(() => {
      client.events.emit(RoomEvent.MyMembership, target, KnownMembership.Join);
    });
    expect([...store.get(forgetRoomIssueAtom).keys()]).toEqual([other]);
  });

  it.each(['rejoined', 'forgotten'])(
    'does not show a delayed Forget failure after the room was %s',
    async (change) => {
      const store = createStore();
      const roomId = '!r:test';
      const cover = document.createElement('div');
      store.set(drawerNoticeSlotAtom, cover);
      leave.mockResolvedValue({});
      let reject!: (error: Error) => void;
      forget.mockReturnValue(
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        })
      );
      act(() =>
        root.render(
          <Provider store={store}>
            <LeaveRoomPrompt roomId={roomId} onLeft={vi.fn()} requestClose={vi.fn()} />
            <ForgetRoomNotice />
          </Provider>
        )
      );
      fireEvent.click(screen.getByRole('switch', { name: 'Forget this room' }));
      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Leave and forget' }))
      );
      expect(forget).toHaveBeenCalledOnce();
      expect(within(cover).queryByRole('alert')).toBeNull();
      act(() => {
        if (change === 'rejoined') {
          client.events.emit(RoomEvent.MyMembership, getRoom(roomId), KnownMembership.Join);
        } else client.events.emit(ClientEvent.DeleteRoom, roomId);
      });
      await act(async () => reject(new Error('Earlier Forget failed')));
      expect(within(cover).queryByRole('alert')).toBeNull();
      expect(store.get(forgetRoomIssueAtom).size).toBe(0);
    }
  );

  it('does not start optional Forget if the client deactivates during Leave', async () => {
    let finish!: () => void;
    leave.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      })
    );
    forget.mockResolvedValue({});
    show();
    fireEvent.click(screen.getByRole('switch', { name: 'Forget this room' }));
    fireEvent.click(screen.getByRole('button', { name: 'Leave and forget' }));
    expect(leave).toHaveBeenCalledOnce();
    act(() => root.render(null));
    markClientDeactivated(client as unknown as MatrixClient);
    await act(async () => finish());
    expect(forget).not.toHaveBeenCalled();
  });

  it('does not overwrite another account’s Forget issue for the same room after deactivation', async () => {
    const store = createStore();
    leave.mockResolvedValue({});
    let reject: (error: Error) => void;
    forget.mockReturnValue(
      new Promise<void>((_resolve, fail) => {
        reject = fail;
      })
    );
    const { onLeft } = show(store);
    fireEvent.click(screen.getByRole('switch', { name: 'Forget this room' }));
    await act(async () => screen.getByRole('button', { name: 'Leave and forget' }).click());
    expect(onLeft).toHaveBeenCalledOnce();
    expect(forget).toHaveBeenCalledOnce();

    // The old client may still be draining requests after its account's pages are gone.
    act(() => root.render(null));
    markClientDeactivated(client as unknown as MatrixClient);
    client = makeClient();
    forget.mockRejectedValueOnce(new Error('New account forget failed'));
    show(store);
    fireEvent.click(screen.getByRole('switch', { name: 'Forget this room' }));
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Leave and forget' }))
    );
    const current = store.get(forgetRoomIssueAtom);
    expect(current.size).toBe(1);

    await act(async () => reject(new Error('Forget failed')));

    expect(store.get(forgetRoomIssueAtom)).toBe(current);
  });

  it('keeps the prompt open with the reason, translated, when leaving fails', async () => {
    leave.mockRejectedValue(
      new MatrixError({ errcode: 'M_FORBIDDEN', error: 'You are not in this room.' }, 403)
    );
    const { onLeft, leaveButton } = show();

    await act(async () => leaveButton.click());

    expect(onLeft).not.toHaveBeenCalled();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.firstChild?.textContent).toBe(
      "Failed to leave room! You don't have permission to do this."
    );
    expect(alert?.querySelector('bdi')?.textContent).toBe('M_FORBIDDEN: You are not in this room.');
    expect(leaveButton.disabled).toBe(false);
  });

  it("names no reason it cannot translate, and keeps the error's own text beside it", async () => {
    leave.mockRejectedValue(new Error('Olm machine not ready'));
    const { leaveButton } = show();

    await act(async () => leaveButton.click());

    const alert = document.querySelector('[role="alert"]');
    expect(alert?.firstChild?.textContent?.trim()).toBe('Failed to leave room!');
    expect(alert?.querySelector('bdi')?.textContent).toBe('Olm machine not ready');
  });

  it('closes from Cancel without leaving and has no header close button', () => {
    const { requestClose } = show();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(requestClose).toHaveBeenCalledOnce();
    expect(leave).not.toHaveBeenCalled();
  });

  it('starts on the alertdialog so Enter and Space do not leave the room', async () => {
    show();
    const dialog = screen.getByRole('alertdialog', { name: 'Leave Room' });
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    fireEvent.keyDown(dialog, { key: 'Enter' });
    fireEvent.keyDown(dialog, { key: ' ' });
    expect(leave).not.toHaveBeenCalled();
  });

  const pressBackdrop = () => {
    const backdrop = document.querySelector('[data-modal-layer]')?.firstElementChild;
    if (!backdrop) throw new Error('Missing backdrop');
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
  };

  it.each(['Escape', 'backdrop'] as const)('dismisses an idle prompt via %s', (method) => {
    const { requestClose } = show();
    if (method === 'Escape') fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    else pressBackdrop();
    expect(requestClose).toHaveBeenCalledOnce();
    expect(leave).not.toHaveBeenCalled();
  });

  it('locks dismissal and the Forget toggle while leaving', () => {
    leave.mockImplementationOnce(() => new Promise(() => undefined));
    const { requestClose, leaveButton } = show();
    fireEvent.click(leaveButton);

    const dialog = screen.getByRole('alertdialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    pressBackdrop();
    for (const button of [
      screen.getByRole('button', { name: 'Cancel' }),
      screen.getByRole('switch', { name: 'Forget this room' }),
      leaveButton,
    ]) {
      expect(button).toHaveProperty('disabled', true);
    }
    expect(requestClose).not.toHaveBeenCalled();
    expect(leave).toHaveBeenCalledOnce();
  });

  it("asks in a space's words, offers no forgetting, and leaves", async () => {
    leave.mockResolvedValue({});
    const { onLeft, leaveButton } = show(undefined, SPACE);
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Leave Space');
    expect(dialog?.textContent).toContain('Are you sure you want to leave this space?');
    expect(document.querySelector('[aria-label="Forget this room"]')).toBeNull();

    await act(async () => leaveButton.click());

    expect(leave).toHaveBeenCalledWith(SPACE);
    expect(forget).not.toHaveBeenCalled();
    expect(onLeft).toHaveBeenCalledOnce();
  });

  it("keeps the prompt open with the space's failure line", async () => {
    leave.mockRejectedValue(new Error('nope'));
    const { onLeft, leaveButton } = show(undefined, SPACE);

    await act(async () => leaveButton.click());

    expect(onLeft).not.toHaveBeenCalled();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.firstChild?.textContent?.trim()).toBe('Failed to leave space!');
    expect(leaveButton.disabled).toBe(false);
  });

  it('names the target space or room above the confirmation question when room.name is present, and omits it when absent', () => {
    roomNames.set(SPACE, 'Design Team');
    show(undefined, SPACE);
    const spaceDialog = document.querySelector('[role="alertdialog"]');
    const heading = document.getElementById('leave-room-prompt-heading');
    const question = document.getElementById('leave-room-prompt-heading-question');
    expect(heading?.textContent).toBe('Leave Space');
    expect(question?.previousElementSibling?.id).toBe('leave-room-prompt-heading-target');
    expect(question?.previousElementSibling?.textContent).toBe('Design Team');
    expect(spaceDialog?.getAttribute('aria-describedby')).toBe(
      'leave-room-prompt-heading-target leave-room-prompt-heading-question'
    );

    act(() => root.render(<span />));
    roomNames.clear();
    show(undefined, '!r:test');
    const unnamedDialog = document.querySelector('[role="alertdialog"]');
    const unnamedQuestion = document.getElementById('leave-room-prompt-heading-question');
    expect(unnamedQuestion?.previousElementSibling).toBeNull();
    expect(unnamedDialog?.getAttribute('aria-describedby')).toBe(
      'leave-room-prompt-heading-question'
    );
  });
});
