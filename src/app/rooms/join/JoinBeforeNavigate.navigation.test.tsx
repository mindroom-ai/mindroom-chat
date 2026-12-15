import React from 'react';
import { EventEmitter } from 'node:events';
import { ClientEvent, JoinRule, RoomType, type MatrixClient } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  createMemoryRouter,
  MemoryRouter,
  RouterProvider,
  Route,
  Routes,
  useLocation,
  useNavigationType,
} from 'react-router-dom';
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

it('stays on the explicit preview until Forget succeeds, even if sync drops its actions first', async () => {
  const roomId = '!departed:example.org';
  let finish = () => {};
  const response = new Promise<object>((resolve) => {
    finish = () => resolve({});
  });
  const events = new EventEmitter();
  const room = { roomId, name: 'Departed room', getMyMembership: () => 'leave' };
  let cached = true;
  const client = {
    ...mx,
    getRoom: () => (cached ? room : null),
    forget: vi.fn(() => response),
    on: events.on.bind(events),
    removeListener: events.removeListener.bind(events),
  } as unknown as MatrixClient;
  mocks.summary = { room_id: roomId, name: room.name, join_rule: JoinRule.Invite };
  const router = createMemoryRouter(
    [
      {
        path: ROOM_LINK_PATH,
        element: <JoinBeforeNavigate roomIdOrAlias={roomId} redirectToCanonical />,
      },
      { path: '/home/', element: <div /> },
    ],
    { initialEntries: [`/room/${encodeURIComponent(roomId)}/`] }
  );
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(
      <MatrixClientProvider value={client}>
        <RouterProvider router={router} />
      </MatrixClientProvider>
    );
  });
  expect(router.state.location.pathname).toContain('/room/');
  const findForget = () =>
    view!.root
      .findAllByType('button')
      .find((button) => button.findAll((node) => node.children.includes('Forget Room')).length > 0);
  const forgetButton = findForget();
  expect(forgetButton).toBeDefined();
  act(() => {
    forgetButton?.props.onClick();
  });
  expect(client.forget).toHaveBeenCalledExactlyOnceWith(roomId);
  act(() => {
    cached = false;
    events.emit(ClientEvent.DeleteRoom, roomId);
  });
  expect(findForget()).toBeUndefined();
  expect(router.state.location.pathname).toContain('/room/');
  await act(() => {
    finish();
    return response.then(() => undefined);
  });
  expect(router.state.location.pathname).toBe('/home/');
  expect(router.state.historyAction).toBe('REPLACE');
  act(() => view?.unmount());
});
