import React, { useEffect } from 'react';
import { EventEmitter } from 'node:events';
import { createStore, Provider } from 'jotai';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import {
  ClientEvent,
  JoinRule,
  RoomEvent,
  RoomType,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AsyncStatus } from '../../lib/hooks/useAsyncCallback';
import { ClientStartupProvider } from '../../matrix/ClientStartupContext';
import { allRoomsAtom, useBindAllRoomsAtom } from '../../matrix/state/roomList';
import { RoomRoute } from '../../room/RoomRoute';
import { SpaceRouteProvider } from '../../sidebar/space/Space';
import {
  HOME_ROOM_PATH,
  ROOM_LINK_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  THREADS_ROOM_PATH,
} from '../../routes/paths';
import { getHomeRoomPath, getSpaceRoomPath, getThreadsRoomPath } from '../../routes/pathUtils';
import { declineInvite } from '../../notifications/inbox/declineInvite';
import { JoinBeforeNavigate } from './JoinBeforeNavigate';

const summaryLoaderMock = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  state: undefined as unknown,
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  props: undefined as unknown,
  retry: vi.fn(),
  resolvedViaServers: undefined as string[] | undefined,
  verifiedRoomId: undefined as string | undefined,
  useRealLoader: false,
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

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));

vi.mock('../../ui/page/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) => children,
  PageHeader: ({ children }: { children?: React.ReactNode }) => children,
}));

vi.mock('../../avatars/RoomAvatar', () => ({
  RoomAvatar: ({ renderFallback }: { renderFallback: () => React.ReactNode }) => renderFallback(),
}));

vi.mock('../RoomCard.css', () => ({
  ActionButton: 'ActionButton',
  CardGrid: 'CardGrid',
  RoomCardBase: 'RoomCardBase',
  RoomCardTopic: 'RoomCardTopic',
}));

vi.mock('../RoomSummaryLoader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../RoomSummaryLoader')>();
  return {
    ...actual,
    RoomSummaryLoader: (props: React.ComponentProps<typeof actual.RoomSummaryLoader>) => {
      if (summaryLoaderMock.useRealLoader) return <actual.RoomSummaryLoader {...props} />;
      const { children, ...request } = props;
      summaryLoaderMock.props = request;
      return children(
        summaryLoaderMock.state as Parameters<typeof children>[0],
        summaryLoaderMock.retry,
        summaryLoaderMock.resolvedViaServers,
        summaryLoaderMock.verifiedRoomId
      );
    },
  };
});

vi.mock('../../room/RoomTopicViewer', () => ({
  RoomTopicViewer: () => null,
}));

vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: vi.fn(),
    navigateSpace: vi.fn(),
  }),
}));

vi.mock('../../lib/hooks/useScreenSize', () => ({
  ScreenSize: { Mobile: 'Mobile' },
  useScreenSizeContext: () => 'Desktop',
}));

const mx = {
  getRoom: vi.fn(() => null),
  joinRoom: vi.fn(),
  knockRoom: vi.fn(),
  mxcUrlToHttp: vi.fn(() => 'https://example.org/media/private'),
  on: vi.fn(),
  removeListener: vi.fn(),
} as unknown as MatrixClient;

describe('JoinBeforeNavigate room access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    summaryLoaderMock.resolvedViaServers = undefined;
    summaryLoaderMock.verifiedRoomId = undefined;
    summaryLoaderMock.state = {
      status: AsyncStatus.Success,
      data: {
        room_id: '!private:example.org',
        name: 'Private room',
        avatar_url: 'mxc://example.org/private',
        topic: 'Private discussion',
        canonical_alias: '#private:example.org',
        world_readable: false,
        guest_can_join: false,
        num_joined_members: 12,
        join_rule: JoinRule.Knock,
        membership: 'leave',
      },
    };
  });

  it('knocks on an alias through its resolved room and routing servers', async () => {
    summaryLoaderMock.resolvedViaServers = ['resident.example.org'];
    const renderer = create(<></>);
    act(() => {
      renderer.update(
        <MatrixClientProvider value={mx}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias="#private:example.org" />
          </MemoryRouter>
        </MatrixClientProvider>
      );
    });

    expect(renderer.root.findAll((node) => node.children.includes('Request to join'))).toHaveLength(
      1
    );
    expect(renderer.root.findAll((node) => node.children.includes('Join'))).toHaveLength(0);
    expect(summaryLoaderMock.props).toEqual({
      roomIdOrAlias: '#private:example.org',
      viaServers: undefined,
    });

    const requestButton = renderer.root
      .findAllByType('button')
      .find(
        (button) => button.findAll((node) => node.children.includes('Request to join')).length > 0
      );
    await act(() => requestButton?.props.onClick());
    const form = renderer.root.find((node) => node.type === 'form');
    await act(async () => {
      form.props.onSubmit({
        preventDefault: vi.fn(),
        target: { reasonInput: { value: '' } },
      });
      await Promise.resolve();
    });

    expect(mx.knockRoom).toHaveBeenCalledWith('!private:example.org', {
      reason: undefined,
      viaServers: ['resident.example.org'],
    });
  });

  it('joins an alias through its resolved room and routing servers', async () => {
    summaryLoaderMock.resolvedViaServers = ['resident.example.org'];
    summaryLoaderMock.state = {
      status: AsyncStatus.Success,
      data: {
        room_id: '!public:example.org',
        name: 'Public room',
        join_rule: JoinRule.Public,
        membership: 'leave',
      },
    };
    const renderer = create(<></>);
    act(() => {
      renderer.update(
        <MatrixClientProvider value={mx}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias="#public:example.org" />
          </MemoryRouter>
        </MatrixClientProvider>
      );
    });
    const joinButton = renderer.root
      .findAllByType('button')
      .find((button) => button.findAll((node) => node.children.includes('Join')).length > 0);

    await act(async () => {
      joinButton?.props.onClick();
      await Promise.resolve();
    });

    expect(mx.joinRoom).toHaveBeenCalledWith('!public:example.org', {
      viaServers: ['resident.example.org'],
    });
  });

  it('does not expose Join while room access discovery is pending', () => {
    summaryLoaderMock.state = { status: AsyncStatus.Loading };
    const renderer = create(<></>);
    act(() => {
      renderer.update(
        <MatrixClientProvider value={mx}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias="!private:example.org" />
          </MemoryRouter>
        </MatrixClientProvider>
      );
    });

    expect(renderer.root.findAll((node) => node.children.includes('Checking access'))).toHaveLength(
      1
    );
    expect(renderer.root.findAll((node) => node.children.includes('Join'))).toHaveLength(0);
  });

  it('retries failed room access discovery without attempting to join', async () => {
    summaryLoaderMock.state = {
      status: AsyncStatus.Error,
      error: new Error('Summary unavailable'),
    };
    const renderer = create(<></>);
    act(() => {
      renderer.update(
        <MatrixClientProvider value={mx}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias="!private:example.org" />
          </MemoryRouter>
        </MatrixClientProvider>
      );
    });
    const retryButton = renderer.root
      .findAllByType('button')
      .find(
        (button) => button.findAll((node) => node.children.includes('Retry room info')).length > 0
      );

    await act(() => retryButton?.props.onClick());

    expect(summaryLoaderMock.retry).toHaveBeenCalledOnce();
    expect(mx.joinRoom).not.toHaveBeenCalled();
  });

  it('treats an omitted rule in a successful summary as public', async () => {
    summaryLoaderMock.state = {
      status: AsyncStatus.Success,
      data: {
        room_id: '!private:example.org',
        name: 'Incomplete private room',
      },
    };
    const renderer = create(<></>);
    act(() => {
      renderer.update(
        <MatrixClientProvider value={mx}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias="!private:example.org" />
          </MemoryRouter>
        </MatrixClientProvider>
      );
    });

    const joinButton = renderer.root
      .findAllByType('button')
      .find((button) => button.findAll((node) => node.children.includes('Join')).length > 0);

    await act(() => joinButton?.props.onClick());

    expect(joinButton).toBeDefined();
    expect(mx.joinRoom).toHaveBeenCalledWith('!private:example.org', { viaServers: undefined });
  });

  it('allows an invited user to accept an invite-only room deep link', async () => {
    summaryLoaderMock.state = {
      status: AsyncStatus.Success,
      data: {
        room_id: '!invited:example.org',
        name: 'Invited room',
        join_rule: JoinRule.Invite,
        membership: 'invite',
      },
    };
    const renderer = create(<></>);
    act(() => {
      renderer.update(
        <MatrixClientProvider value={mx}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias="!invited:example.org" />
          </MemoryRouter>
        </MatrixClientProvider>
      );
    });
    const joinButton = renderer.root
      .findAllByType('button')
      .find((button) => button.findAll((node) => node.children.includes('Join')).length > 0);

    await act(() => joinButton?.props.onClick());

    expect(mx.joinRoom).toHaveBeenCalledWith('!invited:example.org', {
      viaServers: undefined,
    });
  });

  it('keeps invite-only rooms blocked without an invitation', () => {
    summaryLoaderMock.state = {
      status: AsyncStatus.Success,
      data: {
        room_id: '!invite-only:example.org',
        name: 'Invite-only room',
        join_rule: JoinRule.Invite,
        membership: 'leave',
      },
    };
    const renderer = create(<></>);
    act(() => {
      renderer.update(
        <MatrixClientProvider value={mx}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias="!invite-only:example.org" />
          </MemoryRouter>
        </MatrixClientProvider>
      );
    });

    expect(
      renderer.root.findAll((node) => node.children.includes('Access unavailable'))
    ).toHaveLength(1);
    expect(renderer.root.findAll((node) => node.children.includes('Retry room info'))).toHaveLength(
      0
    );
    expect(renderer.root.findAll((node) => node.children.includes('Join'))).toHaveLength(0);
    expect(mx.joinRoom).not.toHaveBeenCalled();
  });
});

describe('invite handoff in the existing room and Space routes', () => {
  const roomId = '!target:example.org';
  const alias = '#target:example.org';
  const eventId = '$reply/x';
  const via = 'relay.example.org';
  const search = `?via=${via}&focusEvent=1&threadId=%24thread`;
  const hash = '#anchor';
  const state = { openedFrom: 'link' };

  async function open(
    scenario:
      | 'knock-event'
      | 'invite-room'
      | 'invite-space'
      | 'local-invite'
      | 'wrong-target'
      | 'knock-refresh',
    unresolved?: 'event' | 'section' | 'space',
    refreshSummary = false
  ) {
    const local = scenario === 'local-invite';
    const space = scenario === 'invite-space';
    const refetch = scenario === 'knock-refresh';
    const knock = scenario === 'knock-event' || refetch;
    const wrong = scenario === 'wrong-target';
    const cachedId = wrong ? '!unrelated:example.org' : roomId;
    let membership = local ? 'invite' : knock ? 'knock' : 'leave';
    let serverMembership = membership;
    let cached = local;
    summaryLoaderMock.useRealLoader = refreshSummary;
    summaryLoaderMock.verifiedRoomId = roomId;
    summaryLoaderMock.resolvedViaServers = [via];
    summaryLoaderMock.state = local
      ? { status: AsyncStatus.Error, error: new Error('Room summary unavailable') }
      : {
          status: AsyncStatus.Success,
          data: {
            room_id: cachedId,
            membership,
            name: 'Target preview',
            join_rule: knock ? JoinRule.Knock : JoinRule.Invite,
            room_type: space ? RoomType.Space : undefined,
          },
        };
    const events = new EventEmitter();
    const room = {
      roomId: cachedId,
      name: 'Local invitation',
      getMyMembership: () => membership,
      isSpaceRoom: () => space,
      getCanonicalAlias: () => null,
      getAltAliases: () => [],
      getMember: () => null,
      getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
      getMxcAvatarUrl: () => null,
      getJoinedMemberCount: () => 0,
      getType: () => undefined,
      getJoinRule: () => JoinRule.Invite,
      on: vi.fn(),
      removeListener: vi.fn(),
    } as unknown as Room;
    let finish = () => {};
    const result = new Promise<Room>((resolve) => {
      finish = () => {
        serverMembership = 'join';
        resolve(room);
      };
    });
    let lookups = 0;
    const deleteRoom = (id: string) => {
      if (id === cachedId) cached = false;
      events.emit(ClientEvent.DeleteRoom, id);
    };
    const client = {
      ...mx,
      getRoom: (id: string) => (cached && id === cachedId ? room : null),
      getRooms: () => (cached ? [room] : []),
      getSafeUserId: () => '@me:example.org',
      getRoomIdForAlias: vi.fn(async () => {
        if ((local || refetch || unresolved) && (!refreshSummary || lookups++ === 0)) {
          throw new Error('Initial route lookup failed');
        }
        return { room_id: roomId, servers: [via] };
      }),
      getRoomSummary: vi.fn(async () => ({
        room_id: roomId,
        name: 'Target preview',
        membership: serverMembership,
        join_rule: knock ? JoinRule.Knock : JoinRule.Invite,
      })),
      joinRoom: vi.fn(() => result),
      knockRoom: vi.fn(),
      leave: vi.fn(),
      forget: vi.fn(async (id: string) => deleteRoom(id)),
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
    } as unknown as MatrixClient;
    const storeRoom = () => {
      cached = true;
      events.emit(ClientEvent.Room, room);
    };
    const sync = (next: string, store = true) => {
      membership = next;
      cached = store;
      events.emit(RoomEvent.MyMembership, room, next);
      if (store) storeRoom();
    };
    const landed = vi.fn();
    function Landed() {
      useEffect(() => {
        landed();
      }, []);
      return null;
    }
    function BindMembership() {
      useBindAllRoomsAtom(client);
      return null;
    }
    const pathname =
      local || knock || unresolved === 'event' || refreshSummary
        ? `/room/${encodeURIComponent(local || refetch || unresolved ? alias : roomId)}/${encodeURIComponent(eventId)}`
        : unresolved === 'section'
          ? getThreadsRoomPath(alias, eventId)
          : space
            ? getSpaceRoomPath(unresolved ? alias : roomId, '!leaf:example.org', eventId)
            : getHomeRoomPath(alias);
    const router = createMemoryRouter(
      [
        {
          path: ROOM_LINK_PATH,
          element: (
            <RoomRoute redirectToCanonical>
              <Landed />
            </RoomRoute>
          ),
        },
        {
          path: HOME_ROOM_PATH,
          element: (
            <RoomRoute>
              <Landed />
            </RoomRoute>
          ),
        },
        {
          path: THREADS_ROOM_PATH,
          element: (
            <RoomRoute>
              <Landed />
            </RoomRoute>
          ),
        },
        {
          path: SPACE_PATH,
          element: (
            <SpaceRouteProvider>
              <Landed />
            </SpaceRouteProvider>
          ),
          children: [{ path: SPACE_ROOM_PATH, element: null }],
        },
      ],
      { initialEntries: [{ pathname, search, hash, state }] }
    );
    const replaces: string[] = [];
    const stop = router.subscribe(({ location }) => replaces.push(location.pathname));
    const store = createStore();
    const queryClient = new QueryClient();
    let view!: ReturnType<typeof create>;
    await act(async () => {
      view = create(
        <Provider store={store}>
          <QueryClientProvider client={queryClient}>
            <MatrixClientProvider value={client}>
              <ClientStartupProvider hasCompletedInitialSync>
                <BindMembership />
                <RouterProvider router={router} />
              </ClientStartupProvider>
            </MatrixClientProvider>
          </QueryClientProvider>
        </Provider>
      );
    });
    const button = (label: string) =>
      view.root
        .findAllByType('button')
        .find((node) => node.findAll((child) => child.children.includes(label)).length > 0);
    return {
      button,
      hasText: (text: string) =>
        view.root.findAll((node) => node.children.includes(text)).length > 0,
      client,
      deleteRoom,
      finish,
      landed,
      pathname,
      queryClient,
      replaces,
      router,
      storeRoom,
      sync,
      publishInvite: () => {
        summaryLoaderMock.state = {
          status: AsyncStatus.Success,
          data: {
            room_id: roomId,
            membership: 'invite',
            name: 'Target preview',
            join_rule: JoinRule.Knock,
          },
        };
        store.set(allRoomsAtom, { type: 'PUT', roomId: '!other:example.org' });
      },
      close: () => {
        stop();
        act(() => view.unmount());
        queryClient.clear();
        summaryLoaderMock.useRealLoader = false;
      },
    };
  }

  it.each(['knock-event', 'invite-room', 'invite-space'] as const)(
    'uses the existing route after a late %s invitation',
    async (scenario) => {
      const f = await open(scenario);
      expect(f.button('Join')).toBeUndefined();
      if (scenario === 'knock-event') expect(f.button('Request sent')?.props.disabled).toBe(true);
      act(() => f.sync('invite'));
      expect(f.button('Join')?.props.disabled).toBe(false);
      expect(f.button('Request sent')).toBeUndefined();
      await act(() => f.button('Join')?.props.onClick());
      expect(f.client.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, { viaServers: [via] });
      expect(f.client.knockRoom).not.toHaveBeenCalled();
      expect(f.button('Decline')?.props.disabled).toBe(true);
      await act(async () => {
        f.finish();
      });
      expect(f.button('Join')?.props.disabled).toBe(true);
      expect(f.button('Decline')?.props.disabled).toBe(true);
      expect(f.replaces).toEqual([]);
      act(() => f.sync('join'));
      const pathname = scenario === 'knock-event' ? getHomeRoomPath(roomId, eventId) : f.pathname;
      expect(f.router.state.location).toMatchObject({ pathname, search, hash, state });
      expect(f.replaces).toEqual(scenario === 'knock-event' ? [pathname] : []);
      expect(f.landed).toHaveBeenCalledOnce();
      f.close();
    }
  );

  it.each([
    ['knock-event', 'event', getHomeRoomPath(roomId, eventId)],
    ['invite-room', 'event', getHomeRoomPath(roomId, eventId)],
    ['invite-room', 'section', getThreadsRoomPath(roomId, eventId)],
    ['invite-space', 'space', getSpaceRoomPath(roomId, '!leaf:example.org', eventId)],
  ] as const)(
    'opens a verified %s after sync when the %s route still has no ID',
    async (scenario, route, pathname) => {
      const f = await open(scenario, route);
      try {
        act(() => f.sync('invite'));
        await act(() => f.button('Join')?.props.onClick());
        expect(f.client.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, { viaServers: [via] });
        expect(f.client.knockRoom).not.toHaveBeenCalled();
        if (route === 'event') {
          await act(async () => {
            f.finish();
          });
          expect(f.button('Join')?.props.disabled).toBe(true);
          expect(f.button('Decline')?.props.disabled).toBe(true);
        }
        expect(f.replaces).toEqual([]);
        // Sync can deliver membership before the SDK has stored a Room or the POST has settled.
        act(() => f.sync('join', false));
        expect(f.replaces).toEqual([]);
        act(() => f.storeRoom());
        expect(f.router.state.location).toMatchObject({ pathname, search, hash, state });
        expect(f.replaces).toEqual([pathname]);
        expect(f.landed).toHaveBeenCalledOnce();
        expect(f.button('Join')).toBeUndefined();
        expect(f.button('Decline')).toBeUndefined();
        if (route !== 'event')
          await act(async () => {
            f.finish();
          });
        expect(f.replaces).toEqual([pathname]);
      } finally {
        f.close();
      }
    }
  );

  it.each([
    ['knock-event', 'alias', false],
    ['invite-room', 'alias', false],
    ['invite-room', 'alias', true],
    ['invite-room', 'room ID', false],
  ] as const)(
    'handles a focus-refreshed joined summary before SDK sync for %s via %s (cancelled: %s)',
    async (scenario, address, cancelled) => {
      const byId = address === 'room ID';
      const f = await open(scenario, byId ? undefined : 'event', true);
      const expectSummary = async (membership: string) => {
        await act(async () => {
          await vi.waitFor(() => {
            const summary = f.queryClient.getQueryData([
              'room-summary',
              byId ? roomId : alias,
              [via],
            ]);
            expect(summary).toMatchObject({ membership });
          });
        });
      };
      try {
        await expectSummary(scenario === 'knock-event' ? 'knock' : 'leave');
        // The query cache can update before its observer renders the preview and subscribes to sync.
        await vi.waitFor(async () => {
          await act(async () => {});
          expect(
            f.hasText(scenario === 'knock-event' ? 'Request sent' : 'Access unavailable')
          ).toBe(true);
        });
        act(() => f.sync('invite'));
        await act(() => f.button('Join')?.props.onClick());
        expect(f.client.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, { viaServers: [via] });
        await act(async () => {
          f.finish();
        });
        expect(f.replaces).toEqual([]);
        const decline = f.button('Decline');
        expect(decline?.props.disabled).toBe(true);
        act(() => {
          focusManager.setFocused(false);
          focusManager.setFocused(true);
        });
        await expectSummary('join');
        await vi.waitFor(async () => {
          await act(async () => {});
          expect(f.button('Join')).toBeUndefined();
        });
        expect(f.client.getRoomSummary).toHaveBeenCalledTimes(2);
        expect(f.client.getRoomIdForAlias).toHaveBeenCalledTimes(byId ? 0 : 2);
        expect(f.replaces).toEqual([]);
        expect(f.button('Decline')).toBe(decline);
        expect(decline?.props.disabled).toBe(true);
        if (cancelled) act(() => f.sync('leave'));
        act(() => f.sync('join'));
        if (cancelled) {
          expect(f.replaces).toEqual([]);
          expect(f.landed).not.toHaveBeenCalled();
        } else {
          const pathname = getHomeRoomPath(roomId, eventId);
          expect(f.router.state.location).toMatchObject({ pathname, search, hash, state });
          expect(f.replaces).toEqual([pathname]);
          expect(f.landed).toHaveBeenCalledOnce();
        }
      } finally {
        f.close();
        focusManager.setFocused(undefined);
      }
    }
  );

  it.each(['unsolicited', 'new history entry'] as const)(
    'does not use a verified alias for a %s join',
    async (trigger) => {
      const f = await open('invite-room', 'event');
      try {
        act(() => f.sync('invite'));
        if (trigger === 'new history entry') {
          await act(() => f.button('Join')?.props.onClick());
          await act(() => f.router.navigate(`${f.pathname}${search}#different-visit`));
        }
        act(() => f.sync('join'));
        expect(f.router.state.location.pathname).toBe(f.pathname);
        expect(f.replaces).toEqual(trigger === 'unsolicited' ? [] : [f.pathname]);
        expect(f.landed).not.toHaveBeenCalled();
      } finally {
        f.close();
      }
    }
  );

  it('withdraws Join after a target-only DeleteRoom and accepts a later invite', async () => {
    const f = await open('invite-room');
    try {
      act(() => f.sync('invite'));
      expect(f.button('Join')?.props.disabled).toBe(false);
      act(() => f.deleteRoom('!other:example.org'));
      expect(f.button('Join')?.props.disabled).toBe(false);
      // The Activity popover uses this helper without navigating the preview or delivering Leave sync.
      await act(async () => {
        await declineInvite(f.client, roomId);
      });
      expect(f.client.leave).toHaveBeenCalledExactlyOnceWith(roomId);
      expect(f.client.forget).toHaveBeenCalledExactlyOnceWith(roomId);
      expect(f.client.getRoom(roomId)).toBeNull();
      expect(f.button('Join')).toBeUndefined();
      expect(f.button('Decline')).toBeUndefined();
      expect(f.replaces).toEqual([]);
      act(() => f.sync('invite'));
      expect(f.button('Join')?.props.disabled).toBe(false);
      await act(() => f.button('Join')?.props.onClick());
      expect(f.client.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, { viaServers: [via] });
    } finally {
      f.close();
    }
  });

  it('cannot accept a late invite while its Decline request is pending', async () => {
    const f = await open('invite-room');
    let deny = (_error: Error) => {};
    vi.mocked(f.client.leave).mockReturnValue(
      new Promise<never>((_resolve, reject) => {
        deny = reject;
      })
    );
    act(() => f.sync('invite'));
    await act(() => f.button('Decline')?.props.onClick());
    expect(f.button('Join')?.props.disabled).toBe(true);
    expect(f.button('Decline')?.props.disabled).toBe(true);
    await act(() => f.button('Decline')?.props.onClick());
    await act(() => f.button('Join')?.props.onClick());
    expect(f.client.leave).toHaveBeenCalledExactlyOnceWith(roomId);
    expect(f.client.joinRoom).not.toHaveBeenCalled();
    await act(async () => {
      deny(new Error('Decline failed'));
    });
    expect(f.button('Join')?.props.disabled).toBe(false);
    f.close();
  });

  it('preserves HTTP-first navigation for a verified local invite with no usable remote summary', async () => {
    const f = await open('local-invite');
    expect(f.button('Join')?.props.disabled).toBe(false);
    await act(() => f.button('Join')?.props.onClick());
    expect(f.client.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, { viaServers: [via] });
    await act(async () => {
      f.finish();
    });
    const pathname = getHomeRoomPath(roomId, eventId);
    expect(f.router.state.location).toMatchObject({ pathname, search, hash, state });
    expect(f.replaces).toEqual([pathname]);
    act(() => f.sync('join'));
    expect(f.landed).toHaveBeenCalledOnce();
    f.close();
  });

  it('keeps the old HTTP handoff when a knock summary confirms the invite before the POST settles', async () => {
    const f = await open('knock-refresh');
    act(() => f.sync('invite'));
    await act(() => (f.button('Join') ?? f.button('Request to join'))?.props.onClick());
    expect(f.client.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, { viaServers: [via] });
    act(() => f.publishInvite());
    await act(async () => {
      f.finish();
    });
    expect(f.router.state.location.pathname).toBe(getHomeRoomPath(roomId, eventId));
    act(() => f.sync('join'));
    expect(f.landed).toHaveBeenCalledOnce();
    f.close();
  });

  it('does not enable Join when an invite-only summary points outside the verified alias target', async () => {
    const f = await open('wrong-target');
    act(() => f.sync('invite'));
    expect(f.button('Join')).toBeUndefined();
    expect(f.client.joinRoom).not.toHaveBeenCalled();
    f.close();
  });
});
