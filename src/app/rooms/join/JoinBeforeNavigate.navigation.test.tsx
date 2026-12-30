import React from 'react';
import { EventEmitter } from 'node:events';
import {
  ClientEvent,
  HTTPError,
  JoinRule,
  RoomEvent,
  RoomType,
  SyncState,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { createStore, Provider } from 'jotai';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createMemoryRouter, Outlet, RouterProvider, useLocation } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { makeNavToActivePathAtom } from '../../routes/navToActivePath';
import {
  DIRECT_ROOM_PATH,
  HOME_ROOM_PATH,
  ROOM_LINK_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  SPACE_THREADS_PATH,
} from '../../routes/paths';
import {
  getDirectRoomPath,
  getHomeRoomPath,
  getSpacePath,
  getSpaceRoomPath,
  getSpaceThreadsPath,
} from '../../routes/pathUtils';
import { NavToActivePathProvider } from '../../routes/useNavToActivePath';
import { pendingRoomExitAtom } from '../../navigation/useRoomExit';
import { ClientLayout } from '../../shell/ClientLayout';
import { ForgetRoomNotice, forgetRoomIssueAtom } from '../ForgetRoomNotice';
import { JoinBeforeNavigate } from './JoinBeforeNavigate';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { ClientStartupProvider } from '../../matrix/ClientStartupContext';
import { RoomRoute } from '../../room/RoomRoute';
import { SpaceRouteProvider } from '../../sidebar/space/Space';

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

vi.mock('../../ui/page/PageScroll', () => ({}));
vi.mock('../../ui/nav/NavItem', () => ({}));
vi.mock('../../ui/nav/NavCategoryHeader', () => ({}));
vi.mock('../../sidebar/room-nav/RoomNavCategoryButton', () => ({}));
vi.mock('../../sidebar/room-nav/RoomNavItem', () => ({}));
vi.mock('../../sidebar/threads/LiveThreadsDock', () => ({ LiveThreadsDock: () => null }));
vi.mock('../../notifications/MarkRoomsReadMenuItem', () => ({}));

vi.mock('../../matrix/session/useSessionStore', () => ({
  useActiveSession: () => ({ sessionId: 'preview-session' }),
}));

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
const directEvent = getDirectRoomPath(joinedId, eventId);
const bareEvent = getSpaceRoomPath(joinedId, eventId);
const spaceThreads = getSpaceThreadsPath(joinedId);
const canonical = `/room/${encodeURIComponent(joinedId)}/${encodeURIComponent(eventId)}/`;
const alias = '#room:example.org';
const aliasEvent = getHomeRoomPath(alias, eventId);
const bareAliasEvent = getSpaceRoomPath(alias, eventId);
const canonicalAliasEvent = `/room/${encodeURIComponent(alias)}/${encodeURIComponent(eventId)}/`;
const directoryServers = [
  'directory.example',
  'backup.example',
  'third.example',
  'fourth.example',
  'fifth.example',
];
const rawDirectoryServers = [
  ' ',
  ' directory.example ',
  'directory.example',
  ...directoryServers.slice(1),
  'sixth.example',
];

const makeQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

async function waitForButton(view: ReactTestRenderer, label: string) {
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(findButton(view, label)).toBeDefined();
  });
  return findButton(view, label);
}

it.each([
  { label: 'Home event', pathname: homeEvent, landing: homeEvent },
  { label: 'cancel in place', pathname: homeEvent, landing: homeEvent, cancelled: true },
  { label: 'cancel after redirect', pathname: canonical, landing: homeEvent, cancelled: true },
  {
    label: 'cached ban at replacement',
    pathname: canonical,
    landing: homeEvent,
    atReplacement: 'ban',
  },
  {
    label: 'stale cached leave at replacement',
    pathname: canonical,
    landing: homeEvent,
    atReplacement: 'leave',
  },
  {
    label: 'stale cached knock at replacement',
    pathname: canonical,
    landing: homeEvent,
    atReplacement: 'knock',
  },
  { label: 'Home alias event', pathname: aliasEvent, landing: aliasEvent },
  { label: 'stale cached alias', pathname: aliasEvent, landing: aliasEvent, cached: true },
  { label: 'Space threads', pathname: spaceThreads, landing: spaceThreads },
  { label: 'canonical event', pathname: canonical, landing: homeEvent },
  {
    label: 'Direct event',
    pathname: canonical,
    landing: directEvent,
    direct: true,
  },
  {
    label: 'Direct event updated during Join',
    pathname: canonical,
    landing: directEvent,
    directUpdate: 'before-response',
  },
  {
    label: 'Home event when Direct is updated after Join',
    pathname: canonical,
    landing: homeEvent,
    directUpdate: 'after-response',
  },
  {
    label: 'offline alias',
    pathname: canonicalAliasEvent,
    landing: homeEvent,
    retry: true,
    offline: true,
  },
  { label: 'bare event', pathname: bareEvent, landing: homeEvent },
  { label: 'bare Direct event', pathname: bareEvent, landing: directEvent, direct: true },
  {
    label: 'bare alias event retry',
    pathname: bareAliasEvent,
    landing: homeEvent,
    retry: true,
  },
  {
    label: 'bare Direct alias event retry',
    pathname: bareAliasEvent,
    landing: directEvent,
    retry: true,
    direct: true,
  },
  {
    label: 'bare Direct alias updated during Join',
    pathname: bareAliasEvent,
    landing: directEvent,
    retry: true,
    directUpdate: 'before-response',
  },
  {
    label: 'Home space alias retry',
    pathname: aliasEvent,
    landing: getSpacePath(joinedId),
    retry: true,
    space: true,
  },
  { label: 'public /room retry', pathname: canonicalAliasEvent, landing: homeEvent, retry: true },
  { label: 'public /home retry', pathname: aliasEvent, landing: aliasEvent, retry: true },
  {
    label: 'late invite after retry (knock)',
    pathname: canonicalAliasEvent,
    landing: homeEvent,
    retry: true,
    lateInviteRule: JoinRule.Knock,
  },
  {
    label: 'late invite after retry (invite-only)',
    pathname: canonicalAliasEvent,
    landing: homeEvent,
    retry: true,
    lateInviteRule: JoinRule.Invite,
  },
  {
    label: 'Space threads retry',
    pathname: getSpaceThreadsPath(alias),
    landing: getSpaceThreadsPath(alias),
    retry: true,
    space: true,
  },
])(
  'opens the same $label destination when Join succeeds before sync',
  async ({
    pathname,
    landing,
    label,
    retry,
    lateInviteRule,
    direct,
    directUpdate,
    offline,
    space = label === 'Space threads',
    cached,
    cancelled,
    atReplacement,
  }) => {
    const store = createStore();
    const queryClient = makeQueryClient();
    const events = new EventEmitter();
    let finishJoin = () => {};
    const joinRoom = vi.fn(async () => {
      if (directUpdate)
        await new Promise<void>((resolve) => {
          finishJoin = resolve;
        });
      return {};
    });
    const knockRoom = vi.fn();
    const markDirect = () =>
      store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([joinedId]) });
    if (direct) markDirect();
    let membership = 'leave';
    let storedAtReplacement = false;
    const room = {
      roomId: joinedId,
      getMyMembership: () => membership,
      getMember: () => (membership === 'ban' ? { membership, events: {} } : undefined),
      isSpaceRoom: () => space,
      getCanonicalAlias: () => null,
      getAltAliases: () => [],
    } as unknown as Room;
    const staleRoom = {
      ...room,
      roomId: '!stale:example.org',
      getCanonicalAlias: () => alias,
      getMyMembership: () => 'leave',
    } as unknown as Room;
    let directoryAvailable = !retry;
    const directoryReply = { room_id: joinedId, servers: rawDirectoryServers };
    let finishDirectory = () => {};
    const directory = new Promise<typeof directoryReply>((resolve) => {
      finishDirectory = () => resolve(directoryReply);
    });
    const getRoomIdForAlias = vi.fn(async () => {
      if (!directoryAvailable) throw new HTTPError('Directory rejected the request', 403);
      return retry ? directory : directoryReply;
    });
    const getRoomSummary = vi.fn(async () => ({
      room_id: joinedId,
      name: 'Room',
      room_type: space ? RoomType.Space : undefined,
      join_rule: lateInviteRule ?? JoinRule.Public,
      membership: 'leave',
    }));
    const client = {
      getRoom: (id: string) => {
        if (cached && id === staleRoom.roomId) return staleRoom;
        return id === joinedId && (membership !== 'leave' || storedAtReplacement) ? room : null;
      },
      getRooms: () => [...(membership !== 'leave' ? [room] : []), ...(cached ? [staleRoom] : [])],
      getRoomIdForAlias,
      getRoomSummary,
      getSafeUserId: () => '@me:example.org',
      getSyncState: () => SyncState.Syncing,
      joinRoom,
      knockRoom,
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
    } as unknown as MatrixClient;
    const viaSearch = retry && !space ? '' : '&via=relay.example&viaServers=backup.example';
    const search = `?focusEvent=1&needsYouOutside=1&threadId=%24root${viaSearch}`;
    const entry = { pathname, search, hash: '#trail', state: { from: 'permalink' } };
    function Landing() {
      return <output data-landed={useLocation()} />;
    }
    let mountLanding = () => {};
    function Home() {
      const [ready, setReady] = React.useState(!atReplacement);
      mountLanding = () => setReady(true);
      return ready ? (
        <RoomRoute>
          <Landing />
        </RoomRoute>
      ) : null;
    }
    const routes = [
      {
        path: HOME_ROOM_PATH,
        element: <Home />,
      },
      {
        path: DIRECT_ROOM_PATH,
        element: <Home />,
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
    ];
    const router = createMemoryRouter(
      [
        {
          element: (
            <ClientLayout nav={null}>
              <Outlet />
            </ClientLayout>
          ),
          children: routes,
        },
      ],
      { initialEntries: [entry] }
    );
    let view!: ReactTestRenderer;
    if (offline) onlineManager.setOnline(false);
    let synced = !offline;
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <Provider store={store}>
          <MatrixClientProvider value={client}>
            <ClientStartupProvider hasCompletedInitialSync={synced}>
              <RouterProvider router={router} />
            </ClientStartupProvider>
          </MatrixClientProvider>
        </Provider>
      </QueryClientProvider>
    );
    try {
      await act(async () => {
        view = create(tree());
      });
      if (pathname === bareEvent) {
        expect(router.state.location).toMatchObject({ ...entry, pathname: landing });
        expect(router.state.historyAction).toBe('REPLACE');
      }
      if (retry) {
        const button = await waitForButton(view, 'Retry room info');
        expect(getRoomSummary).not.toHaveBeenCalled();
        if (offline) {
          expect(getRoomIdForAlias).not.toHaveBeenCalled();
          await act(async () => {
            button?.props.onClick();
            directoryAvailable = true;
            onlineManager.setOnline(true);
            finishDirectory();
            synced = true;
            events.emit(ClientEvent.Sync, SyncState.Prepared);
            view.update(tree());
          });
          await waitForButton(view, 'Join');
          expect(getRoomSummary).toHaveBeenCalledOnce();
          expect(getRoomIdForAlias).toHaveBeenCalledOnce();
          expect(joinRoom).not.toHaveBeenCalled();
          return;
        }
        await act(async () => {
          directoryAvailable = true;
          button?.props.onClick();
        });
        // Holding Retry at the directory keeps the existing preview on screen.
        expect(findButton(view, 'Retry room info')).toBe(button);
        expect(getRoomSummary).not.toHaveBeenCalled();
        await act(async () => finishDirectory());
      }
      if (lateInviteRule) {
        if (lateInviteRule === JoinRule.Knock) {
          await waitForButton(view, 'Request to join');
        } else {
          await vi.waitFor(async () => {
            await act(async () => undefined);
            expect(
              view.root.findAll((node) => node.children.includes('Access unavailable'))
            ).toHaveLength(1);
          });
        }
        expect(findButton(view, 'Join')).toBeUndefined();
        await act(async () => {
          membership = 'invite';
          events.emit(ClientEvent.Room, room);
        });
        expect(findButton(view, 'Request to join')).toBeUndefined();
        expect(findButton(view, 'Decline')?.props.disabled).toBe(false);
      }
      const join = await waitForButton(view, 'Join');
      const canonicalBeforeJoin = pathname === aliasEvent && !retry;
      const httpPath = canonicalBeforeJoin ? homeEvent : landing;
      const finalPath =
        pathname === aliasEvent && !space
          ? homeEvent
          : label === 'Space threads retry'
            ? spaceThreads
            : landing;
      const beforeJoin = router.state.location;
      expect(beforeJoin).toMatchObject({
        ...entry,
        pathname: canonicalBeforeJoin ? homeEvent : pathname === bareEvent ? landing : pathname,
      });
      expect(join?.props.disabled).toBe(false);
      const activate = join?.props.onClick;
      const navigate = directUpdate ? vi.spyOn(router, 'navigate') : undefined;
      await act(async () => activate());
      if (directUpdate) {
        expect(joinRoom).toHaveBeenCalledOnce();
        expect(router.state.location).toBe(beforeJoin);
        expect(navigate).not.toHaveBeenCalled();
        if (directUpdate === 'before-response') await act(async () => markDirect());
        await act(async () => finishJoin());
      }
      if (atReplacement) {
        // The receipt moved while the destination was loading, with neither preview listening.
        await act(async () => {
          membership = atReplacement;
          storedAtReplacement = true;
          mountLanding();
        });
      }
      const handoff = router.state.location;
      expect(handoff).toMatchObject({ ...entry, pathname: httpPath });
      if (beforeJoin.pathname !== httpPath) expect(router.state.historyAction).toBe('REPLACE');
      if (navigate) expect(navigate).toHaveBeenCalledOnce();
      if (directUpdate === 'after-response') {
        await act(async () => markDirect());
        expect(router.state.location).toBe(handoff);
      }
      if (atReplacement === 'ban') {
        await vi.waitFor(async () => {
          await act(async () => undefined);
          expect(
            view.root.findAll((node) => node.children.includes('You are banned from this room.'))
          ).toHaveLength(1);
        });
        expect(view.root.findAll((node) => node.children.includes('Joining'))).toHaveLength(0);
        expect(findButton(view, 'Join')).toBeUndefined();
        expect(joinRoom).toHaveBeenCalledOnce();
        return;
      }
      expect(findButton(view, 'Join')).toBeUndefined();
      expect(findButton(view, 'Back')).toBeDefined();
      expect(view.root.findAll((node) => node.children.includes('Joining'))).toHaveLength(1);
      await act(async () => activate());
      const servers = viaSearch ? ['relay.example', 'backup.example'] : directoryServers;
      const aliasRoute =
        pathname === aliasEvent ||
        pathname === canonicalAliasEvent ||
        (retry && space) ||
        pathname === bareAliasEvent;
      expect(getRoomIdForAlias.mock.calls).toHaveLength(aliasRoute ? (retry ? 2 : 1) : 0);
      expect(getRoomSummary).toHaveBeenCalledExactlyOnceWith(joinedId, servers);
      expect(joinRoom).toHaveBeenCalledExactlyOnceWith(joinedId, { viaServers: servers });
      expect(knockRoom).not.toHaveBeenCalled();
      expect(view.root.findAllByType('output')).toHaveLength(0);
      if (cancelled) {
        await act(async () => {
          events.emit(RoomEvent.MyMembership, room, 'leave');
        });
        await waitForButton(view, 'Join');
        expect(view.root.findAll((node) => node.children.includes('Joining'))).toHaveLength(0);
        expect(router.state.location).toBe(handoff);
        return;
      }
      await act(async () => {
        membership = 'join';
        events.emit(RoomEvent.MyMembership, room, 'join');
        store.set(allRoomsAtom, { type: 'PUT', roomId: joinedId });
      });
      expect(view.root.findByType('output').props['data-landed']).toMatchObject({
        ...entry,
        pathname: finalPath,
      });
      if (finalPath === httpPath) expect(router.state.location).toBe(handoff);
      if (navigate) expect(navigate).toHaveBeenCalledOnce();
      expect(router.state.historyAction).toBe(finalPath === pathname ? 'POP' : 'REPLACE');
      expect(getRoomIdForAlias.mock.calls).toHaveLength(aliasRoute ? (retry ? 2 : 1) : 0);
      expect(joinRoom).toHaveBeenCalledOnce();
      expect(knockRoom).not.toHaveBeenCalled();
      if (label === 'canonical event') {
        // A later removal in the same visit must not revive the completed handoff.
        await act(async () => {
          membership = 'leave';
          events.emit(RoomEvent.MyMembership, room, 'leave');
          store.set(allRoomsAtom, { type: 'DELETE', roomId: joinedId });
        });
        await waitForButton(view, 'Join');
        expect(router.state.location).toBe(handoff);
        expect(joinRoom).toHaveBeenCalledOnce();
      }
    } finally {
      act(() => view.unmount());
      queryClient.clear();
      onlineManager.setOnline(true);
    }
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
    const queryClient = makeQueryClient();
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
      getRoomIdForAlias: vi.fn(async () => ({ room_id: roomId, servers: [] })),
      getRoomSummary: vi.fn(async () => ({
        room_id: roomId,
        name: room.name,
        join_rule: JoinRule.Invite,
      })),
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
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <NavToActivePathProvider value={remembered}>
              <MatrixClientProvider value={client}>
                <RouterProvider router={router} />
                <ForgetRoomNotice />
              </MatrixClientProvider>
            </NavToActivePathProvider>
          </Provider>
        </QueryClientProvider>
      );
    });
    expect(router.state.location.pathname).toBe(pathname);
    const findForget = () =>
      view!.root
        .findAllByType('button')
        .find(
          (button) => button.findAll((node) => node.children.includes('Forget Room')).length > 0
        );
    const forgetButton = await waitForButton(view!, 'Forget Room');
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
    queryClient.clear();
  }
);
