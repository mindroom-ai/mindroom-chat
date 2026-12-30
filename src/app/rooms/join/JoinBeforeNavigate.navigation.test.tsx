import React from 'react';
import { EventEmitter } from 'node:events';
import { ClientEvent, JoinRule, RoomType, type MatrixClient } from 'matrix-js-sdk';
import { createStore, Provider } from 'jotai';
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
import { makeNavToActivePathAtom } from '../../routes/navToActivePath';
import { HOME_ROOM_PATH, ROOM_LINK_PATH, SPACE_ROOM_PATH } from '../../routes/paths';
import { getDirectRoomPath, getHomeRoomPath, getSpaceRoomPath } from '../../routes/pathUtils';
import { NavToActivePathProvider } from '../../routes/useNavToActivePath';
import { pendingRoomExitAtom } from '../../navigation/useRoomExit';
import { ForgetRoomNotice, forgetRoomIssueAtom } from '../ForgetRoomNotice';
import { JoinBeforeNavigate } from './JoinBeforeNavigate';

const mocks = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  summary: undefined as unknown,
  joined: true,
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
    after,
  }: {
    after?: (busy: boolean) => React.ReactNode;
    children: (access: {
      kind: 'join';
      activate: () => void;
      loading: boolean;
      disabled: boolean;
      requested: boolean;
      succeeded: boolean;
    }) => React.ReactNode;
  }) => (
    <>
      {mocks.joined &&
        children({
          kind: 'join',
          activate: vi.fn(),
          loading: false,
          disabled: true,
          requested: false,
          succeeded: true,
        })}
      {after?.(false)}
    </>
  ),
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
    mocks.joined = true;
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
    mocks.joined = false;
    mocks.summary = { room_id: roomId, name: room.name, join_rule: JoinRule.Invite };
    const router = createMemoryRouter(
      [
        {
          path: pattern,
          element: (
            <JoinBeforeNavigate
              roomIdOrAlias={previewAddress}
              redirectToCanonical={pattern === ROOM_LINK_PATH}
            />
          ),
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
