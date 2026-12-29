import React from 'react';
import { EventEmitter } from 'node:events';
import {
  ClientEvent,
  JoinRule,
  RoomEvent,
  RoomType,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { createStore, Provider } from 'jotai';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AsyncStatus } from '../../lib/hooks/useAsyncCallback';
import { makeNavToActivePathAtom } from '../../routes/navToActivePath';
import {
  HOME_ROOM_PATH,
  ROOM_LINK_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  SPACE_THREADS_PATH,
} from '../../routes/paths';
import {
  getDirectRoomPath,
  getHomeRoomPath,
  getSpaceRoomPath,
  getSpaceThreadsPath,
} from '../../routes/pathUtils';
import { NavToActivePathProvider } from '../../routes/useNavToActivePath';
import { pendingRoomExitAtom } from '../../navigation/useRoomExit';
import { ForgetRoomNotice, forgetRoomIssueAtom } from '../ForgetRoomNotice';
import { JoinBeforeNavigate } from './JoinBeforeNavigate';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { ClientStartupProvider } from '../../matrix/ClientStartupContext';
import { RoomRoute } from '../../room/RoomRoute';
import { SpaceRouteProvider } from '../../sidebar/space/Space';

const mocks = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  summary: undefined as unknown,
}));

vi.mock('../../ui/page/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) => children,
  PageHeader: ({ children }: { children?: React.ReactNode }) => children,
}));

vi.mock('../../avatars/RoomAvatar', () => ({
  RoomAvatar: () => null,
}));

vi.mock('../RoomCard.css', () => ({
  ActionButton: 'ActionButton',
  RoomCardBase: 'RoomCardBase',
  RoomCardTopic: 'RoomCardTopic',
}));

vi.mock('../RoomSummaryLoader', () => ({
  RoomSummaryLoader: ({
    children,
  }: {
    children: (state: unknown, retry: () => void) => React.ReactNode;
  }) => children({ status: AsyncStatus.Success, data: mocks.summary }, vi.fn()),
}));

vi.mock('../../ui/page/PageScroll', () => ({}));
vi.mock('../../ui/nav/NavItem', () => ({}));
vi.mock('../../ui/nav/NavCategoryHeader', () => ({}));
vi.mock('../../sidebar/room-nav/RoomNavCategoryButton', () => ({}));
vi.mock('../../sidebar/room-nav/RoomNavItem', () => ({}));
vi.mock('../../sidebar/threads/LiveThreadsDock', () => ({ LiveThreadsDock: () => null }));
vi.mock('../../notifications/MarkRoomsReadMenuItem', () => ({}));

vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

const mx = {
  getRoom: () => null,
  on: () => undefined,
  removeListener: () => undefined,
} as unknown as MatrixClient;

const findButton = (view: ReactTestRenderer, label: string) =>
  view.root
    .findAllByType('button')
    .find((button) => button.findAll((node) => node.children.includes(label)).length > 0);

const joinedId = '!room:example.org';
const eventId = '$event/x';
const homeEvent = getHomeRoomPath(joinedId, eventId);
const spaceThreads = getSpaceThreadsPath(joinedId);
const canonical = `/room/${encodeURIComponent(joinedId)}/${encodeURIComponent(eventId)}/`;
const alias = '#room:example.org';
const aliasEvent = getHomeRoomPath(alias, eventId);

it.each([
  { label: 'Home event', pathname: homeEvent, landing: homeEvent },
  { label: 'Home alias event', pathname: aliasEvent, landing: aliasEvent },
  { label: 'Space threads', pathname: spaceThreads, landing: spaceThreads },
  { label: 'canonical event', pathname: canonical, landing: homeEvent },
  { label: 'bare event', pathname: getSpaceRoomPath(joinedId, eventId), landing: homeEvent },
])(
  'opens the same $label destination when Join succeeds before sync',
  async ({ pathname, landing, label }) => {
    const store = createStore();
    const events = new EventEmitter();
    const space = label === 'Space threads';
    const joinRoom = vi.fn(async () => ({}));
    const knockRoom = vi.fn();
    const room = {
      roomId: joinedId,
      getMyMembership: () => 'join',
      isSpaceRoom: () => space,
      getCanonicalAlias: () => null,
      getAltAliases: () => [],
    } as unknown as Room;
    let joined = false;
    const client = {
      getRoom: (id: string) => (joined && id === joinedId ? room : null),
      getRooms: () => (joined ? [room] : []),
      getRoomIdForAlias: vi.fn(async () => ({ room_id: joinedId })),
      joinRoom,
      knockRoom,
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
    } as unknown as MatrixClient;
    mocks.summary = {
      room_id: joinedId,
      name: 'Room',
      room_type: space ? RoomType.Space : undefined,
      join_rule: JoinRule.Public,
      membership: 'leave',
    };
    const search =
      '?focusEvent=1&needsYouOutside=1&threadId=%24root&via=relay.example&via=backup.example';
    const entry = { pathname, search, hash: '#trail', state: { from: 'permalink' } };
    function Landing() {
      return <output data-landed={useLocation()} />;
    }
    const router = createMemoryRouter(
      [
        {
          path: HOME_ROOM_PATH,
          element: (
            <RoomRoute>
              <Landing />
            </RoomRoute>
          ),
        },
        {
          path: ROOM_LINK_PATH,
          element: (
            <RoomRoute redirectToCanonical>
              <Landing />
            </RoomRoute>
          ),
        },
        {
          path: SPACE_PATH,
          element: (
            <SpaceRouteProvider>
              <Landing />
            </SpaceRouteProvider>
          ),
          children: [
            { path: SPACE_THREADS_PATH, element: null },
            { path: SPACE_ROOM_PATH, element: null },
          ],
        },
      ],
      { initialEntries: [entry] }
    );
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <Provider store={store}>
          <MatrixClientProvider value={client}>
            <ClientStartupProvider hasCompletedInitialSync>
              <RouterProvider router={router} />
            </ClientStartupProvider>
          </MatrixClientProvider>
        </Provider>
      );
    });
    const beforeJoin = router.state.location;
    expect(beforeJoin).toMatchObject({
      ...entry,
      pathname: label === 'bare event' ? landing : pathname,
    });
    const join = findButton(view, 'Join');
    expect(join?.props.disabled).toBe(false);
    await act(async () => {
      join?.props.onClick();
    });
    expect(router.state.location).toEqual(beforeJoin);
    expect(findButton(view, 'Join')?.props.disabled).toBe(true);
    await act(async () => {
      join?.props.onClick();
    });
    expect(joinRoom).toHaveBeenCalledOnce();
    expect(view.root.findAllByType('output')).toHaveLength(0);
    await act(async () => {
      joined = true;
      events.emit(RoomEvent.MyMembership, room, 'join');
      store.set(allRoomsAtom, { type: 'PUT', roomId: joinedId });
    });
    expect(view.root.findByType('output').props['data-landed']).toMatchObject({
      ...entry,
      pathname: landing,
    });
    expect(router.state.historyAction).toBe(
      pathname === canonical || label === 'bare event' ? 'REPLACE' : 'POP'
    );
    expect(joinRoom).toHaveBeenCalledExactlyOnceWith(joinedId, {
      viaServers: ['relay.example', 'backup.example'],
    });
    expect(knockRoom).not.toHaveBeenCalled();
    act(() => view.unmount());
  }
);

const departedId = '!departed:example.org';
const departedAlias = '#departed%2Farchive:example.org';
const childId = '!child:example.org';

it.each([
  [HOME_ROOM_PATH, getHomeRoomPath(departedId), departedId],
  [ROOM_LINK_PATH, `/room/${encodeURIComponent(departedAlias)}/`, departedAlias],
  // SpaceRouteProvider can preview the space, not the second segment named by the leaf route.
  [SPACE_ROOM_PATH, getSpaceRoomPath(departedId, childId), departedId],
])(
  'exits only the preview target on %s when Forget succeeds',
  async (pattern, pathname, previewAddress) => {
    const roomId = departedId;
    const otherSpace = '!other-space:example.org';
    const remembered = makeNavToActivePathAtom('@exit:example.org');
    const store = createStore();
    const kept = { pathname: getSpaceRoomPath(otherSpace, childId), search: '', hash: '' };
    store.set(remembered, { type: 'PUT', navId: otherSpace, path: kept });
    store.set(remembered, {
      type: 'PUT',
      navId: 'home',
      path: { pathname: getHomeRoomPath(roomId), search: '', hash: '' },
    });
    if (previewAddress === departedAlias) {
      store.set(remembered, {
        type: 'PUT',
        navId: 'direct',
        path: { pathname: getDirectRoomPath(departedAlias), search: '', hash: '' },
      });
    }
    let finish = () => {};
    const response = new Promise<object>((resolve) => {
      finish = () => resolve({});
    });
    const events = new EventEmitter();
    const room = { roomId, name: 'Departed room', getMyMembership: () => 'leave' };
    let cached = true;
    const client = {
      ...mx,
      getRoom: (id: string) => (cached && id === roomId ? room : null),
      forget: vi.fn(() => response),
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
    } as unknown as MatrixClient;
    const issue = { client, error: new Error('Earlier optional Forget failed') };
    const laterIssue = { client, error: new Error('Another room could not be forgotten') };
    store.set(
      forgetRoomIssueAtom,
      new Map([
        [roomId, issue],
        [childId, laterIssue],
      ])
    );
    mocks.summary = { room_id: roomId, name: room.name, join_rule: JoinRule.Invite };
    const router = createMemoryRouter(
      [
        {
          path: pattern,
          element: <JoinBeforeNavigate roomIdOrAlias={previewAddress} />,
        },
        { path: '/home/', element: <div /> },
      ],
      { initialEntries: [pathname] }
    );
    let view: ReactTestRenderer | undefined;
    await act(async () => {
      view = create(
        <Provider store={store}>
          <NavToActivePathProvider value={remembered}>
            <MatrixClientProvider value={client}>
              <RouterProvider router={router} />
              <ForgetRoomNotice />
            </MatrixClientProvider>
          </NavToActivePathProvider>
        </Provider>
      );
    });
    expect(router.state.location.pathname).toBe(pathname);
    const findForget = () =>
      view!.root
        .findAllByType('button')
        .find(
          (button) => button.findAll((node) => node.children.includes('Forget Room')).length > 0
        );
    const forgetButton = findForget();
    expect(forgetButton).toBeDefined();
    act(() =>
      store.set(pendingRoomExitAtom, {
        client,
        key: router.state.location.key,
        roomId,
        preview: true,
      })
    );
    expect(findForget()?.props.disabled).toBe(true);
    act(() => store.set(pendingRoomExitAtom, undefined));
    act(() => {
      forgetButton?.props.onClick();
    });
    expect(client.forget).toHaveBeenCalledExactlyOnceWith(roomId);
    expect(store.get(forgetRoomIssueAtom).get(roomId)).toBe(issue);
    act(() => {
      cached = false;
      events.emit(ClientEvent.DeleteRoom, roomId);
    });
    expect(findForget()).toBeUndefined();
    expect(router.state.location.pathname).toBe(pathname);
    await act(() => {
      finish();
      return response.then(() => undefined);
    });
    expect(router.state.location.pathname).toBe('/home/');
    expect(router.state.historyAction).toBe('REPLACE');
    expect(store.get(forgetRoomIssueAtom)).toEqual(new Map([[childId, laterIssue]]));
    expect(store.get(remembered).get('home')).toBeUndefined();
    expect(store.get(remembered).get('direct')).toBeUndefined();
    expect(store.get(remembered).get(otherSpace)).toEqual(kept);
    act(() => view?.unmount());
  }
);
