import React from 'react';
import { JoinRule, RoomType, type MatrixClient } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AsyncStatus } from '../../lib/hooks/useAsyncCallback';
import { HOME_ROOM_PATH, ROOM_LINK_PATH } from '../../routes/paths';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { JoinBeforeNavigate } from './JoinBeforeNavigate';

const mocks = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  summary: undefined as unknown,
  navigateRoom: vi.fn(),
  navigateRoomThreadDirect: vi.fn(),
  navigateSpace: vi.fn(),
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

// The join itself succeeded; what is left is where the app goes next.
vi.mock('../RoomAccessControl', () => ({
  RoomAccessControl: ({
    children,
  }: {
    children: (access: {
      kind: 'join';
      activate: () => void;
      loading: boolean;
      requested: boolean;
      succeeded: boolean;
    }) => React.ReactNode;
  }) =>
    children({
      kind: 'join',
      activate: vi.fn(),
      loading: false,
      requested: false,
      succeeded: true,
    }),
}));

vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: mocks.navigateRoom,
    navigateRoomThreadDirect: mocks.navigateRoomThreadDirect,
    navigateSpace: mocks.navigateSpace,
  }),
}));

const mx = {
  getRoom: () => null,
  on: () => undefined,
  removeListener: () => undefined,
} as unknown as MatrixClient;

const renderJoined = (props: React.ComponentProps<typeof JoinBeforeNavigate>) => {
  act(() => {
    create(
      <MatrixClientProvider value={mx}>
        <JoinBeforeNavigate {...props} />
      </MatrixClientProvider>
    );
  });
};

describe('JoinBeforeNavigate after a join', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.summary = {
      room_id: '!room:example.org',
      name: 'Room',
      join_rule: JoinRule.Public,
      membership: 'leave',
    };
  });

  it('opens a joined space at its space path', () => {
    mocks.summary = { ...(mocks.summary as object), room_type: RoomType.Space };
    renderJoined({ roomIdOrAlias: '#team:example.org' });

    expect(mocks.navigateSpace).toHaveBeenCalledWith('!room:example.org', { replace: true });
    expect(mocks.navigateRoom).not.toHaveBeenCalled();
  });

  it('opens a joined room at the event the link named', () => {
    renderJoined({ roomIdOrAlias: '!room:example.org', eventId: '$event' });

    expect(mocks.navigateRoom).toHaveBeenCalledWith('!room:example.org', '$event', {
      replace: true,
    });
    expect(mocks.navigateSpace).not.toHaveBeenCalled();
  });

  it('keeps the full room link when Join succeeds before sync delivers the room', () => {
    const roomId = '!room:example.org';
    const eventId = '$event/x';
    const search =
      '?focusEvent=1&forkRoom=%21source%3Aexample.org&forkThread=%24root&forkAt=%24point';
    const hash = '#focus';
    const state = { from: 'permalink' };
    const pathname = `/room/${encodeURIComponent(roomId)}/${encodeURIComponent(eventId)}`;
    function Landing() {
      const location = useLocation();
      return <output data-landed={location} data-action={useNavigationType()} />;
    }

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <MemoryRouter initialEntries={[{ pathname, search, hash, state }]}>
          <MatrixClientProvider value={mx}>
            <Routes>
              <Route
                path={ROOM_LINK_PATH}
                element={
                  <JoinBeforeNavigate
                    roomIdOrAlias={roomId}
                    eventId={eventId}
                    redirectToCanonical
                  />
                }
              />
              <Route path={HOME_ROOM_PATH} element={<Landing />} />
            </Routes>
          </MatrixClientProvider>
        </MemoryRouter>
      );
    });
    const landing = renderer.root.findByType('output');
    expect(landing.props['data-landed']).toMatchObject({
      pathname: getHomeRoomPath(roomId, eventId),
      search,
      hash,
      state,
    });
    expect(landing.props['data-action']).toBe('REPLACE');
  });

  it('keeps the thread the link opened', () => {
    renderJoined({ roomIdOrAlias: '!room:example.org', threadId: '$root' });

    expect(mocks.navigateRoomThreadDirect).toHaveBeenCalledWith(
      '!room:example.org',
      '$root',
      undefined,
      { replace: true }
    );
    expect(mocks.navigateRoom).not.toHaveBeenCalled();
  });
});
