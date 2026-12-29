import React from 'react';
import { EventEmitter } from 'node:events';
import { MemoryRouter } from 'react-router-dom';
import {
  ClientEvent,
  JoinRule,
  MatrixError,
  RoomEvent,
  SyncState,
  type MatrixClient,
  type RoomSummary,
} from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AsyncStatus } from '../../lib/hooks/useAsyncCallback';
import type { RoomSummaryState } from '../RoomSummaryLoader';
import { JoinBeforeNavigate } from './JoinBeforeNavigate';

type MockSummaryState =
  | Exclude<RoomSummaryState, { status: AsyncStatus.Success }>
  | { status: AsyncStatus.Success; data: Partial<RoomSummary> & Pick<RoomSummary, 'room_id'> };

const summaryLoaderMock = vi.hoisted(() => ({
  state: undefined as MockSummaryState | undefined,
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  props: undefined as unknown,
  retry: vi.fn(),
  resolvedViaServers: undefined as string[] | undefined,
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

vi.mock('../RoomSummaryLoader', () => ({
  RoomSummaryLoader: ({
    children,
    ...props
  }: {
    children: (
      state: MockSummaryState | undefined,
      retry: () => void,
      viaServers?: string[],
      directoryId?: string
    ) => React.ReactNode;
    roomIdOrAlias: string;
    viaServers?: string[];
  }) => {
    summaryLoaderMock.props = props;
    return children(
      summaryLoaderMock.state,
      summaryLoaderMock.retry,
      summaryLoaderMock.resolvedViaServers,
      summaryLoaderMock.state?.status === AsyncStatus.Success
        ? summaryLoaderMock.state.data.room_id
        : undefined
    );
  },
}));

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

vi.mock('jotai', async () => {
  const actual = await vi.importActual<typeof import('jotai')>('jotai');
  return {
    ...actual,
    useAtomValue: () => [],
  };
});

const mx = {
  getRoom: vi.fn(() => null),
  joinRoom: vi.fn(),
  knockRoom: vi.fn(),
  mxcUrlToHttp: vi.fn(() => 'https://example.org/media/private'),
  on: vi.fn(),
  removeListener: vi.fn(),
} as unknown as MatrixClient;

describe('JoinBeforeNavigate names the room it knows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    summaryLoaderMock.resolvedViaServers = undefined;
  });

  const inviteState = new Map<string, { getContent: () => Record<string, unknown> }>([
    ['m.room.topic', { getContent: () => ({ topic: 'Planning notes' }) }],
  ]);
  const invitedRoom = {
    roomId: '!invited:example.org',
    name: 'Invited planning room',
    myUserId: '@me:example.org',
    getMyMembership: () => 'invite',
    getLiveTimeline: () => ({
      getState: () => ({ getStateEvents: (type: string) => inviteState.get(type) }),
    }),
    getMxcAvatarUrl: () => null,
    getCanonicalAlias: () => null,
    getJoinedMemberCount: () => 0,
    getType: () => undefined,
    getJoinRule: () => JoinRule.Invite,
    getMember: (userId: string) =>
      userId === '@me:example.org'
        ? { events: { member: { getSender: () => '@host:example.org' } } }
        : { name: 'Room Host' },
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  const roomClient = {
    ...mx,
    getRoom: vi.fn((roomId: string) => (roomId === invitedRoom.roomId ? invitedRoom : null)),
    getSafeUserId: () => '@me:example.org',
    http: { authedRequest: vi.fn(async () => ({})) },
  } as unknown as MatrixClient;

  const renderPage = (roomIdOrAlias: string, client: MatrixClient) => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<></>);
    });
    act(() => {
      renderer.update(
        <MatrixClientProvider value={client}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias={roomIdOrAlias} />
          </MemoryRouter>
        </MatrixClientProvider>
      );
    });
    return renderer;
  };
  const headerText = (renderer: ReturnType<typeof create>) =>
    renderer.root.findByType('h1').children.join('');
  const textOf = (node: unknown): string =>
    typeof node === 'string'
      ? node
      : ((node as { children?: unknown[] }).children ?? []).map(textOf).join('');
  const hasText = (renderer: ReturnType<typeof create>, text: string) =>
    renderer.root.findAll((node) => node.children.includes(text)).length > 0;

  it.each([
    ['#field-notes:example.org', '#field-notes:example.org'],
    ['!room:example.org', '#canonical:example.org'],
  ])('uses the address in the header and the name on the card for %s', (address, target) => {
    const name = 'Field notes';
    summaryLoaderMock.state = {
      status: AsyncStatus.Success,
      data: {
        room_id: '!room:example.org',
        canonical_alias: '#canonical:example.org',
        name,
      },
    };
    const renderer = renderPage(address, mx);
    expect(headerText(renderer)).toBe(target);
    expect(hasText(renderer, name)).toBe(true);
  });

  it('uses an explicit summary name even when it matches the SDK placeholder', () => {
    summaryLoaderMock.state = {
      status: AsyncStatus.Success,
      data: { room_id: '!private:example.org', name: 'Empty room', join_rule: JoinRule.Public },
    };
    const renderer = renderPage('!private:example.org', mx);
    expect(headerText(renderer)).toBe('Empty room');
    expect(
      renderer.root
        .findAll((node) => node.type === 'p' || node.type === 'span')
        .some((node) => node.children.includes('Empty room'))
    ).toBe(true);
  });

  it('shows an invite from its own state while the summary cannot be loaded', () => {
    summaryLoaderMock.state = { status: AsyncStatus.Error, error: new Error('offline') };
    const renderer = renderPage(invitedRoom.roomId, roomClient);

    expect(headerText(renderer)).toBe('Invited planning room');
    expect(hasText(renderer, 'Invited planning room')).toBe(true);
    expect(hasText(renderer, 'Planning notes')).toBe(true);
    expect(hasText(renderer, 'Join')).toBe(true);
    expect(hasText(renderer, 'Decline')).toBe(true);
    expect(hasText(renderer, 'Retry room info')).toBe(false);
  });

  it('shows the cached invite while the summary is still loading', () => {
    summaryLoaderMock.state = { status: AsyncStatus.Loading };
    const renderer = renderPage(invitedRoom.roomId, roomClient);

    expect(hasText(renderer, 'Checking access')).toBe(false);
    expect(hasText(renderer, 'Decline')).toBe(true);
  });

  it.each(['invite', 'leave', 'ban'])(
    'uses the latest sync membership (%s) rather than the delayed knock summary',
    async (latest) => {
      const events = new EventEmitter();
      const roomId = invitedRoom.roomId;
      let cached = false;
      const client = {
        ...roomClient,
        getRoom: (id: string) => (cached && id === roomId ? invitedRoom : null),
        on: events.on.bind(events),
        removeListener: events.removeListener.bind(events),
      } as unknown as MatrixClient;
      const tree = () => (
        <MatrixClientProvider value={client}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias={roomId} />
          </MemoryRouter>
        </MatrixClientProvider>
      );
      summaryLoaderMock.state = { status: AsyncStatus.Loading };
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(tree());
      });
      expect(hasText(renderer, 'Checking access')).toBe(true);
      act(() => {
        events.emit(RoomEvent.MyMembership, invitedRoom, 'invite');
      });
      expect(hasText(renderer, 'Decline')).toBe(false);
      // The SDK can emit membership before it stores the room for the first time.
      act(() => {
        cached = true;
        events.emit(ClientEvent.Room, invitedRoom);
      });
      expect(hasText(renderer, 'Join')).toBe(true);
      expect(hasText(renderer, 'Decline')).toBe(true);
      if (latest !== 'invite') {
        // Model a membership notification before the cached Room object changes.
        act(() => {
          events.emit(RoomEvent.MyMembership, invitedRoom, latest);
        });
      }
      summaryLoaderMock.state = {
        status: AsyncStatus.Success,
        data: {
          room_id: roomId,
          name: 'Server room',
          join_rule: JoinRule.Knock,
          membership: 'knock',
        },
      };
      act(() => renderer.update(tree()));
      expect(hasText(renderer, 'Server room')).toBe(true);
      expect(hasText(renderer, 'Request sent')).toBe(false);
      expect(hasText(renderer, 'Decline')).toBe(latest === 'invite');
      expect(hasText(renderer, 'Forget Room')).toBe(latest !== 'invite');
      expect(hasText(renderer, 'You are banned from this room.')).toBe(latest === 'ban');
      expect(hasText(renderer, 'Request to join')).toBe(latest === 'leave');
      if (latest === 'invite') {
        vi.mocked(mx.joinRoom).mockRejectedValueOnce(
          new MatrixError({ errcode: 'M_FORBIDDEN', error: 'Access denied' }, 403)
        );
        const button = (label: string) =>
          renderer.root
            .findAllByType('button')
            .find((node) => node.findAll((child) => child.children.includes(label)).length > 0);
        expect(button('Join')?.props.disabled).toBe(false);
        await act(async () => {
          button('Join')?.props.onClick();
        });
        expect(mx.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, { viaServers: undefined });
        expect(renderer.root.findByProps({ role: 'alert' })).toBeDefined();
        expect(button('Decline')?.props.disabled).toBe(false);
        expect(button('Join')?.props.disabled).toBe(false);
        await act(async () => {
          button('Join')?.props.onClick();
        });
        expect(mx.joinRoom).toHaveBeenCalledTimes(2);
        expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
        expect(button('Decline')).toBeUndefined();
        expect(hasText(renderer, 'Joining')).toBe(true);
      } else {
        expect(hasText(renderer, 'Join')).toBe(false);
        expect(mx.joinRoom).not.toHaveBeenCalled();
      }
      expect(mx.knockRoom).not.toHaveBeenCalled();
      act(() => renderer.unmount());
    }
  );

  it.each(['leave', 'knock'])(
    'keeps acceptance pending while a stale %s summary arrives',
    async (membership) => {
      let finish!: () => void;
      const joinRoom = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      );
      const client = { ...roomClient, joinRoom } as unknown as MatrixClient;
      const tree = () => (
        <MatrixClientProvider value={client}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias={invitedRoom.roomId} />
          </MemoryRouter>
        </MatrixClientProvider>
      );
      summaryLoaderMock.state = { status: AsyncStatus.Loading };
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(tree());
      });
      const button = (label: string) =>
        renderer.root.findAllByType('button').find((node) => textOf(node) === label);
      act(() => {
        (button('Join')?.props.onClick as () => void)();
      });
      expect(joinRoom).toHaveBeenCalledOnce();
      summaryLoaderMock.state = {
        status: AsyncStatus.Success,
        data: { room_id: invitedRoom.roomId, join_rule: JoinRule.Knock, membership },
      };
      await act(async () => renderer.update(tree()));
      expect(button('Join')?.props.disabled).toBe(true);
      expect(button('Decline')?.props.disabled).toBe(true);
      await act(async () => finish());
      expect(hasText(renderer, 'Joining')).toBe(true);
      expect(joinRoom).toHaveBeenCalledOnce();
      act(() => renderer.unmount());
    }
  );

  it.each(['leave', 'knock', 'ban'])(
    'reconciles a synced invite with a cached %s summary at mount',
    (membership) => {
      summaryLoaderMock.state = {
        status: AsyncStatus.Success,
        data: {
          room_id: invitedRoom.roomId,
          name: 'Cached summary',
          join_rule: JoinRule.Knock,
          membership,
        },
      };
      const renderer = renderPage(invitedRoom.roomId, roomClient);
      expect(hasText(renderer, 'Cached summary')).toBe(true);
      expect(hasText(renderer, 'Join')).toBe(membership !== 'ban');
      expect(hasText(renderer, 'Decline')).toBe(membership !== 'ban');
      expect(hasText(renderer, 'You are banned from this room.')).toBe(membership === 'ban');
      expect(hasText(renderer, 'Request to join')).toBe(false);
      expect(hasText(renderer, 'Request sent')).toBe(false);
      act(() => renderer.unmount());
    }
  );

  it.each(['join', 'invite'] as const)(
    'does not authorize a stale invitation when the summary says %s',
    (membership) => {
      summaryLoaderMock.state = {
        status: AsyncStatus.Success,
        data: {
          room_id: invitedRoom.roomId,
          name: 'Planning room',
          join_rule: JoinRule.Invite,
          membership,
        },
      };
      const room =
        membership === 'join' ? invitedRoom : { ...invitedRoom, getMyMembership: () => 'leave' };
      const renderer = renderPage(invitedRoom.roomId, {
        ...roomClient,
        getRoom: () => room,
      } as unknown as MatrixClient);
      expect(hasText(renderer, 'Join')).toBe(false);
      expect(hasText(renderer, 'Decline')).toBe(false);
      expect(hasText(renderer, 'Forget Room')).toBe(membership === 'invite');
      act(() => renderer.unmount());
    }
  );

  it('does not use the opaque ID as a heading for a room the client cannot load', () => {
    summaryLoaderMock.state = { status: AsyncStatus.Error, error: new Error('offline') };
    expect(headerText(renderPage('!unknown:example.org', roomClient))).toBe('Room unavailable');
  });

  it.each([false, true])('shows ban details safely (explicit cached name: %s)', (explicitName) => {
    summaryLoaderMock.state = { status: AsyncStatus.Error, error: new Error('forbidden') };
    const members = [
      { userId: '@morgan:example.org', rawDisplayName: 'Morgan <i>Lee</i>', membership: 'join' },
      {
        userId: '@me:example.org',
        membership: 'ban',
        events: {
          member: {
            getSender: () => '@morgan:example.org',
            getContent: () => ({ membership: 'ban', reason: 'Posted a \u202ekcilc\u202c link' }),
          },
        },
      },
    ];
    const bannedRoom = {
      ...invitedRoom,
      roomId: '!banned:example.org',
      name: 'Empty room',
      currentState: {
        getStateEvents: (type: string) =>
          explicitName && type === 'm.room.name'
            ? { getContent: () => ({ name: 'Empty room' }) }
            : null,
      },
      getMyMembership: () => 'ban',
      getMember: (userId: string) => members.find((member) => member.userId === userId) ?? null,
      getMembers: () => members,
    };
    const client = {
      ...roomClient,
      getRoom: vi.fn((roomId: string) => (roomId === bannedRoom.roomId ? bannedRoom : null)),
    } as unknown as MatrixClient;
    const renderer = renderPage(bannedRoom.roomId, client);
    const lines = renderer.root
      .findAll((node) => node.type === 'p' || node.type === 'span')
      .map((node) => textOf(node));

    expect(lines).toContain('Banned by: Morgan <i>Lee</i>');
    expect(lines).toContain('Reason: Posted a <U+202E>kcilc<U+202C> link');
    expect(headerText(renderer)).toBe(explicitName ? 'Empty room' : 'Room unavailable');
    expect(lines).toContain('You are banned from this room.');
    expect(lines.some((line) => /try again|Retry room info/i.test(line))).toBe(false);
  });

  it('names who invited in one bold name, and shows a name that holds markup as text', () => {
    summaryLoaderMock.state = { status: AsyncStatus.Error, error: new Error('offline') };
    const invitedBy = (inviterId: string, rawDisplayName: string) => {
      const members = [
        { userId: inviterId, rawDisplayName, membership: 'join' },
        { userId: '@me:example.org', events: { member: { getSender: () => inviterId } } },
      ];
      const room = {
        ...invitedRoom,
        getMember: (userId: string) => members.find((member) => member.userId === userId) ?? null,
        getMembers: () => members,
      };
      const client = {
        ...roomClient,
        getRoom: vi.fn((roomId: string) => (roomId === room.roomId ? room : null)),
      } as unknown as MatrixClient;
      const bold = renderPage(room.roomId, client).root.findAll((node) => node.type === 'b');
      expect(bold).toHaveLength(1);
      expect(Object.keys(bold[0]?.props ?? {}).sort()).toEqual(['children', 'title']);
      expect(bold[0]?.props.title).toBe(inviterId);
      return bold[0]?.children;
    };

    expect(invitedBy('@host:example.org', 'Room Host')).toEqual(['Room Host']);
    // A name that would add an inline handler to the bold name it fills, read as markup.
    const markup = '<b is onclick="alert(1)">Mallory</b>';
    expect(invitedBy('@mallory:example.org', markup)).toEqual([markup]);
  });

  it('asks for a failed summary again once sync recovers', () => {
    summaryLoaderMock.state = { status: AsyncStatus.Error, error: new Error('offline') };
    renderPage(invitedRoom.roomId, roomClient);
    const onSync = vi
      .mocked(roomClient.on)
      .mock.calls.filter(([event]) => event === ClientEvent.Sync)
      .at(-1)?.[1] as unknown as (state: SyncState, previous: SyncState | null) => void;

    act(() => onSync(SyncState.Error, SyncState.Syncing));
    expect(summaryLoaderMock.retry).not.toHaveBeenCalled();
    act(() => onSync(SyncState.Syncing, SyncState.Error));
    expect(summaryLoaderMock.retry).toHaveBeenCalledOnce();
  });
});
