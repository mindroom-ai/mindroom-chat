import React from 'react';
import { EventEmitter } from 'node:events';
import { MemoryRouter } from 'react-router-dom';
import { JoinRule, RoomEvent, type MatrixClient, type RoomSummary } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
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

describe('JoinBeforeNavigate room access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    summaryLoaderMock.resolvedViaServers = undefined;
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
    expect(summaryLoaderMock.props).toMatchObject({
      roomIdOrAlias: '#private:example.org',
      aliasVisit: expect.any(String),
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

  it.each([
    { joinRule: JoinRule.Knock, before: 'Request to join' },
    { joinRule: JoinRule.Knock, before: 'Request sent' },
    { joinRule: JoinRule.Invite, before: 'Access unavailable' },
  ])('offers Join after a late invite replaces $before', async ({ joinRule, before }) => {
    const roomId = '!private:example.org';
    const pending = before === 'Request sent';
    const viaServers = ['resident.example.org'];
    summaryLoaderMock.resolvedViaServers = viaServers;
    summaryLoaderMock.state = {
      status: AsyncStatus.Success,
      data: {
        room_id: roomId,
        name: 'Private room',
        join_rule: joinRule,
        membership: pending ? 'knock' : 'leave',
      },
    };
    const events = new EventEmitter();
    const client = {
      ...mx,
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
    } as MatrixClient;
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <MatrixClientProvider value={client}>
          <MemoryRouter>
            <JoinBeforeNavigate roomIdOrAlias="#private:example.org" />
          </MemoryRouter>
        </MatrixClientProvider>
      );
    });
    const withLabel = (label: string) =>
      renderer.root.findAll((node) => node.children.includes(label));
    const button = (label: string) =>
      renderer.root
        .findAllByType('button')
        .find((node) => node.findAll((child) => child.children.includes(label)).length > 0);
    expect(withLabel(before)).toHaveLength(1);
    expect(button('Join')).toBeUndefined();
    if (joinRule === JoinRule.Knock) expect(button(before)?.props.disabled).toBe(pending);

    act(() => {
      events.emit(RoomEvent.MyMembership, { roomId }, 'invite');
    });
    expect(button('Join')?.props.disabled).toBe(false);
    expect(withLabel(before)).toHaveLength(0);
    await act(async () => {
      button('Join')?.props.onClick();
      await Promise.resolve();
    });

    expect(mx.joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, { viaServers });
    expect(mx.knockRoom).not.toHaveBeenCalled();
    expect(button('Join')).toBeUndefined();
    expect(withLabel('Joining')).toHaveLength(1);
    act(() => renderer.unmount());
  });
});
