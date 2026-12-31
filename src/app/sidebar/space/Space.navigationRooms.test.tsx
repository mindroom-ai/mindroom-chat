// @vitest-environment jsdom
import React, { useEffect, useLayoutEffect } from 'react';
import { EventEmitter } from 'events';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  createClient,
  Direction,
  FeatureSupport,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  Room,
  RoomEvent,
  RoomStateEvent,
  Thread,
  ThreadEvent,
} from 'matrix-js-sdk';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import { createPreferLiveEventMapper } from '../../event-store/cache/eventRepository';
import { paginateRoomHistory } from '../../event-store/sdk/roomHistoryPageSdk';
import { SPACE_PATH, SPACE_ROOM_PATH } from '../../routes/paths';
import { Space } from './Space';
import { SpaceHeaderLoneAction, SpaceHeaderPairedAction } from './SpaceHeader.css';
import { SpaceRoomSection } from './SpaceRoomSection';
import type { RenderedSpaceRoomSection } from './spaceSectionHelpers';
import { getRoomActivityTimestamp } from '../room-nav/roomActivity';
import { makeSubRoomCategoryId } from '../room-nav/SubRoomRows';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import { seedSidebarFolds } from '../../../test/utils/sidebarFolds';
import { makeClosedNavCategoriesAtom, makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import { ClosedNavCategoriesProvider } from '../../ui/nav/useClosedNavCategories';
import { LoneTouchTarget, PairedTouchTarget } from '../../ui/styles/TouchTarget.css';
import {
  getHomeRoomPath,
  getSpaceLobbyPath,
  getSpacePath,
  getSpaceRoomPath,
  getSpaceThreadsPath,
} from '../../routes/pathUtils';

// Integration tests for Space sidebar navigation: inline collapsible sub-space sections, persisted
// collapse state, scoped collapsed unread indicators, single shortcut hook, and atomic sort reset.

const {
  activeSpace,
  activityByRoom,
  categoryButtonStats,
  dragGroup,
  editableSpaces,
  focusRoute,
  moveSpaceRoomMock,
  openCreateRoomMock,
  openCreateSpaceMock,
  passthrough,
  removeSpaceChildMock,
  rooms,
  screen,
  shortcutCalls,
  subRooms,
} = vi.hoisted(() => {
  const specs = {
    space: { id: '!garden:example.org', name: 'garden', space: true },
    joined: { id: '!seedlings:example.org', name: 'seedlings', space: false },
    invited: { id: '!compost:example.org', name: 'compost', space: false },
    left: { id: '!orchard:example.org', name: 'orchard', space: false },
    organizer: { id: '!organizer:example.org', name: 'Operations', space: true },
    design: { id: '!design:example.org', name: 'Design Team', space: true },
    designReview: { id: '!design-review:example.org', name: 'Design Review', space: false },
    iconSketches: { id: '!icon-sketches:example.org', name: 'Icon Sketches', space: false },
    research: { id: '!research:example.org', name: 'Research Group', space: true },
    readingList: { id: '!reading-list:example.org', name: 'Reading List', space: false },
    interviews: { id: '!interviews:example.org', name: 'Field Interviews', space: false },
    nestedSub: { id: '!nested-sub:example.org', name: 'Nested Sub', space: false },
  };
  const byId = new Map(Object.values(specs).map((spec) => [spec.id, spec]));
  const ids = Object.fromEntries(
    Object.entries(specs).map(([key, spec]) => [key, spec.id])
  ) as Record<keyof typeof specs, string>;
  const editable = new Set<string>();
  const activity = new Map<string, number>();
  const makeRoom = (roomId: string) => {
    const spec = byId.get(roomId);
    const space = spec?.space ?? false;
    const type = space ? 'm.space' : undefined;
    return {
      roomId,
      name: spec?.name ?? roomId.slice(1, roomId.indexOf(':')),
      getCanonicalAlias: () => null,
      getMyMembership: () => 'join',
      isSpaceRoom: () => space,
      on: vi.fn(),
      off: vi.fn(),
      getLastActiveTimestamp: () => activity.get(roomId) ?? 0,
      currentState: { getStateEvents: () => [] },
      getLiveTimeline: () => ({
        getState: () => ({
          getStateEvents: (eventType: string) => {
            if (eventType === 'm.room.create') {
              return {
                getContent: () => ({ type }),
                getSender: () => '@owner:example.org',
                getTs: () => 1000,
              };
            }
            if (eventType === 'm.room.power_levels') {
              return {
                getContent: () => ({
                  state_default: 50,
                  users: { '@alice:example.org': editable.has(roomId) ? 100 : 0 },
                }),
              };
            }
            return null;
          },
        }),
      }),
    };
  };
  const cachedRooms = new Map<string, ReturnType<typeof makeRoom>>();
  const roomOf = (roomId: string) => {
    const known = cachedRooms.get(roomId);
    if (known) return known;
    const room = makeRoom(roomId);
    cachedRooms.set(roomId, room);
    return room;
  };
  return {
    rooms: { ids, of: roomOf },
    activeSpace: { roomId: ids.space },
    activityByRoom: activity,
    editableSpaces: editable,
    focusRoute: { pathname: '/home/', search: '', key: 'default', navigate: vi.fn() },
    moveSpaceRoomMock: vi.fn(async (): Promise<void> => undefined),
    removeSpaceChildMock: vi.fn(async (): Promise<void> => undefined),
    openCreateRoomMock: vi.fn(),
    openCreateSpaceMock: vi.fn(),
    dragGroup: {
      canMoveRoom: undefined as
        ((sourceSpaceId: string, targetSpaceId: string, roomId: string) => boolean) | undefined,
      onMoveRoom: undefined as
        | ((sourceSpaceId: string, targetSpaceId: string, roomId: string) => void | Promise<void>)
        | undefined,
    },
    categoryButtonStats: {
      mounts: new Map<string, number>(),
      unmounts: new Map<string, number>(),
      renders: new Map<string, number>(),
    },
    subRooms: {
      renderRoom: undefined as ((room: unknown) => React.ReactNode) | undefined,
      previewPath: undefined as ((roomId: string) => string) | undefined,
    },
    screen: { size: 'Desktop' },
    shortcutCalls: [] as Array<readonly string[]>,
    passthrough: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  };
});

const ROOM_ORDER = 'io.mindroom.room_order';
let roomOrderEvent: MatrixEvent | undefined;
const storeRoomOrder = (content: Record<string, unknown>) => {
  roomOrderEvent = new MatrixEvent({ type: ROOM_ORDER, content });
};
const setAccountData = vi.fn(async (_type: string, content: Record<string, unknown>) => {
  storeRoomOrder(content);
  return {};
});

const sdkRooms = new Map<string, Room>();
const eventBus = new EventEmitter();
const getRoom = (roomId: string) => sdkRooms.get(roomId) ?? rooms.of(roomId);
const client = Object.assign(eventBus, {
  getRoom,
  getRooms: () => Object.values(rooms.ids).map(getRoom),
  getUserId: () => '@alice:example.org',
  getSafeUserId: () => '@alice:example.org',
  getHomeserverUrl: () => 'https://example.org',
  getAccountData: (type: string) => (type === ROOM_ORDER ? roomOrderEvent : undefined),
  setAccountData,
});

vi.mock('react-router-dom', async (importOriginal) => {
  const router = await importOriginal<typeof import('react-router-dom')>();
  return {
    ...router,
    Link: ({ to, children, ...props }: React.ComponentProps<'a'> & { to: string }) => (
      <a href={to} {...props}>
        {children}
      </a>
    ),
    useNavigate: () => focusRoute.navigate,
    useLocation: (): ReturnType<typeof router.useLocation> => ({
      pathname: focusRoute.pathname,
      search: focusRoute.search,
      hash: '',
      state: null,
      key: focusRoute.key,
    }),
    useParams: () =>
      router.matchPath(SPACE_PATH, focusRoute.pathname)?.params ??
      router.matchPath(SPACE_ROOM_PATH, focusRoute.pathname)?.params ??
      {},
    useNavigationType: () => router.NavigationType.Push,
    useMatch: (pattern: string) => router.matchPath(pattern, focusRoute.pathname),
    useSearchParams: () => [new URLSearchParams(focusRoute.search)],
  };
});
vi.mock('focus-trap-react', () => ({ FocusTrap: passthrough }));
vi.mock('../../ui/page/Page', () => ({
  PageNav: passthrough,
  PageNavContent: ({
    header,
    children,
  }: {
    header: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div>
      {header}
      {children}
    </div>
  ),
  PageNavHeader: passthrough,
}));
vi.mock('../../ui/nav/NavCategoryHeader', () => ({
  NavCategoryHeader: function MockNavCategoryHeader({
    children,
    ref,
    ...props
  }: Record<string, unknown> & { ref?: React.Ref<HTMLDivElement> }) {
    return (
      <div ref={ref} data-nav-category-header {...props}>
        {children as React.ReactNode}
      </div>
    );
  },
}));
vi.mock('../../ui/directional', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ui/directional')>()),
  PopOut: ({ anchor, content }: { anchor?: unknown; content?: React.ReactNode }) =>
    anchor ? <div data-popout>{content}</div> : null,
}));
vi.mock('../../ui/nav/NavOptionsMenu', () => ({
  NavOptionsMenu: ({
    label,
    buttonClassName,
    children,
    wrapButton = (node) => node,
  }: {
    label: string;
    buttonClassName?: string;
    children: (close: () => void) => React.ReactNode;
    wrapButton?: (node: React.ReactNode) => React.ReactNode;
  }) =>
    wrapButton(
      <div data-nav-options={label} aria-label={label} className={buttonClassName}>
        {children(() => undefined)}
      </div>
    ),
}));
vi.mock('../../ui/MenuEntry', async (original) => ({
  ...(await original<typeof import('../../ui/MenuEntry')>()),
  MenuGroup: passthrough,
  MenuEntry: ({ label, onSelect }: { label: string; onSelect: () => void }) => (
    <button type="button" data-menu-entry={label} onClick={onSelect}>
      {label}
    </button>
  ),
}));
vi.mock('../room-nav/RoomNavCategoryButton', () => ({
  RoomNavCategoryButton: function MockRoomNavCategoryButton({
    closed,
    after,
    children,
    ref,
    ...props
  }: React.ComponentPropsWithRef<'button'> & {
    closed?: boolean;
    after?: React.ReactNode;
    children?: React.ReactNode;
    'data-category-id'?: string;
  }) {
    const categoryId = props['data-category-id'] ?? '';
    categoryButtonStats.renders.set(
      categoryId,
      (categoryButtonStats.renders.get(categoryId) ?? 0) + 1
    );
    useEffect(() => {
      categoryButtonStats.mounts.set(
        categoryId,
        (categoryButtonStats.mounts.get(categoryId) ?? 0) + 1
      );
      return () => {
        categoryButtonStats.unmounts.set(
          categoryId,
          (categoryButtonStats.unmounts.get(categoryId) ?? 0) + 1
        );
      };
    }, [categoryId]);
    return (
      <button
        ref={ref}
        type="button"
        data-section-button
        data-closed={closed ? 'true' : 'false'}
        {...props}
      >
        {children}
        {after}
      </button>
    );
  },
}));
// The rows under a room read its state, which these rooms do not have; how Space draws them is kept.
vi.mock('../room-nav/SubRoomRows', async (importOriginal) => {
  const original = await importOriginal<typeof import('../room-nav/SubRoomRows')>();
  return {
    ...original,
    RoomBranch: (props: React.ComponentProps<typeof original.RoomBranch>) => {
      const { parent, renderRow, previewPath } = props;
      if (parent instanceof Room) return <original.RoomBranch {...props} />;
      subRooms.renderRoom = (room) => renderRow(room as Room, true);
      subRooms.previewPath = previewPath;
      return renderRow(parent, false);
    },
  };
});
vi.mock('../useRoomListShortcuts', () => ({
  useRoomListShortcuts: (roomIds: readonly string[]) => {
    shortcutCalls.push(roomIds);
  },
}));
type MockRoomRowProps = {
  room: { roomId: string };
  selected?: boolean;
  linkPath: string;
  spaceId?: string;
  removeFromSpaceId?: string;
  subRoom?: boolean;
  activityTimestamp?: number;
};

const renderMockRoomRow = (
  {
    room,
    selected,
    linkPath,
    spaceId,
    removeFromSpaceId,
    subRoom,
    activityTimestamp,
  }: MockRoomRowProps,
  marker: 'data-sortable-row' | 'data-static-row'
) => (
  <div
    {...{ [marker]: true }}
    data-row-room={room.roomId}
    data-selected={selected ? 'true' : undefined}
    data-link={linkPath}
    data-space={spaceId}
    data-remove-from-space={removeFromSpaceId}
    data-sub-room={subRoom}
    data-activity-ts={activityTimestamp}
  />
);

vi.mock('../room-nav/SortableRoomList', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../room-nav/SortableRoomList')>()),
  SortableRoomGroup: ({
    canMoveRoom,
    onMoveRoom,
    children,
  }: {
    canMoveRoom?: (sourceSpaceId: string, targetSpaceId: string, roomId: string) => boolean;
    onMoveRoom?: (sourceSpaceId: string, targetSpaceId: string, roomId: string) => void;
    children?: React.ReactNode;
  }) => {
    dragGroup.canMoveRoom = canMoveRoom;
    dragGroup.onMoveRoom = onMoveRoom;
    return <div data-sortable-group>{children}</div>;
  },
  useRoomSectionDrop: () => ({}),
  SortableRoomList: ({
    listId,
    reorderDisabled,
    children,
  }: {
    listId: string;
    reorderDisabled?: boolean;
    children?: React.ReactNode;
  }) => (
    <div data-sortable-list={listId} data-reorder-disabled={String(Boolean(reorderDisabled))}>
      {children}
    </div>
  ),
  SortableRoomRow: (props: MockRoomRowProps) => renderMockRoomRow(props, 'data-sortable-row'),
}));
vi.mock('../room-nav/RoomNavItem', () => ({
  RoomNavItem: (props: MockRoomRowProps) => renderMockRoomRow(props, 'data-static-row'),
}));
vi.mock('../../spaces/lobby/spaceChildren', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../spaces/lobby/spaceChildren')>()),
  moveSpaceRoom: moveSpaceRoomMock,
  removeSpaceChild: removeSpaceChildMock,
}));
vi.mock('../../navigation/useCreateRoomModal', () => ({
  useOpenCreateRoomModal: () => openCreateRoomMock,
}));
vi.mock('../../navigation/useCreateSpaceModal', () => ({
  useOpenCreateSpaceModal: () => openCreateSpaceMock,
}));
vi.mock('../../rooms/join/JoinBeforeNavigate', () => ({ JoinBeforeNavigate: () => null }));
vi.mock('../../room/RoomRoute', () => ({ RouteResolving: () => null }));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('../../matrix/hooks/useSpace', () => ({
  useSpace: () => rooms.of(activeSpace.roomId),
  SpaceProvider: passthrough,
}));
vi.mock('../../matrix/hooks/useRoomMeta', () => ({
  useRoomName: (room: { name?: string; roomId: string }) => room.name ?? room.roomId,
  useRoomAvatar: () => undefined,
}));
vi.mock('../../routes/useNavToActivePath', async () => {
  const { atom } = await import('jotai');
  const lastPaths = atom(new Map());
  return { useNavToActivePathAtom: () => lastPaths };
});
vi.mock('../../matrix/hooks/usePowerLevels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/usePowerLevels')>()),
  usePowerLevels: (room: { roomId: string }) => ({
    state_default: 50,
    invite: 50,
    users: { '@alice:example.org': editableSpaces.has(room.roomId) ? 100 : 0 },
  }),
}));
vi.mock('../../matrix/hooks/useRoomCreators', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/useRoomCreators')>()),
  useRoomCreators: () => new Set(),
}));
vi.mock('../../matrix/hooks/useRoomsNotificationPreferences', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/useRoomsNotificationPreferences')>()),
  getRoomNotificationMode: () => undefined,
  useRoomsNotificationPreferencesContext: () => ({}),
}));
vi.mock('../../matrix/state/archivedRooms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/state/archivedRooms')>()),
  useVisibleRooms: (roomIds: string[]) => roomIds,
}));
vi.mock('../threads/LiveThreadsDock', () => ({ LiveThreadsDock: () => null }));
vi.mock('../../lib/hooks/useScreenSize', () => ({
  ScreenSize: { Desktop: 'Desktop', Tablet: 'Tablet', Mobile: 'Mobile' },
  useScreenSizeContext: () => screen.size,
}));
vi.mock('../../command-palette/CommandPaletteSearchField', () => ({
  CommandPaletteSearchField: () => <div data-find-anything />,
}));
vi.mock('../../notifications/MarkRoomsReadMenuItem', () => ({ MarkRoomsReadMenuItem: () => null }));

describe('Space navigation', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
    screen.size = 'Desktop';
    shortcutCalls.length = 0;
    activeSpace.roomId = rooms.ids.space;
    activityByRoom.clear();
    focusRoute.pathname = '/home/';
    focusRoute.search = '';
    focusRoute.key = 'default';
    focusRoute.navigate.mockReset();
    editableSpaces.clear();
    eventBus.removeAllListeners();
    sdkRooms.clear();
    dragGroup.canMoveRoom = undefined;
    dragGroup.onMoveRoom = undefined;
    categoryButtonStats.mounts.clear();
    categoryButtonStats.unmounts.clear();
    categoryButtonStats.renders.clear();
    moveSpaceRoomMock.mockReset();
    removeSpaceChildMock.mockReset();
    openCreateRoomMock.mockReset();
    openCreateSpaceMock.mockReset();
    roomOrderEvent = undefined;
    setAccountData.mockClear();
    localStorage.clear();
  });

  const textOf = (node: ReactTestInstance | string): string =>
    typeof node === 'string' ? node : node.children.map((child) => textOf(child)).join(' ');

  const rows = () =>
    renderer!.root.findAll(
      (node) => typeof node.type === 'string' && 'data-row-room' in node.props
    );

  const rowIds = () => rows().map((node) => node.props['data-row-room']);

  const headerOptions = () => renderer!.root.findByProps({ 'data-nav-options': 'Space Options' });

  const menuEntryLabels = (menu: ReactTestInstance) =>
    menu
      .findAll((node) => node.type === 'button' && 'data-menu-entry' in node.props)
      .map((node) => node.props['data-menu-entry'] as string);

  const sortRadio = (options: ReactTestInstance, label: string) =>
    options.find((node) => node.props.role === 'menuitemradio' && textOf(node).includes(label));

  const sortChoices = (options: ReactTestInstance) => {
    const sort = options.find(
      (node) => node.type === 'button' && textOf(node).trim().startsWith('Sort rooms')
    );
    if (!sort.props['aria-expanded']) {
      act(() => {
        sort.props.onClick();
      });
    }
    return options;
  };

  const sectionButtons = () =>
    renderer!.root.findAll((node) => node.type === 'button' && 'data-section-button' in node.props);

  const spaceNameButtons = () =>
    renderer!.root.findAll((node) => node.type === 'button' && 'data-space-focus' in node.props);
  const spaceNameText = (button: ReactTestInstance) =>
    textOf(
      button.find((node) => typeof node.type === 'string' && 'data-own-direction' in node.props)
    ).trim();
  const spaceNameButton = (label: string) =>
    spaceNameButtons().find((node) => spaceNameText(node) === label)!;

  const unreadDots = (node: ReactTestInstance) =>
    node.findAll((child) => typeof child.type === 'string' && 'data-unread' in child.props);

  const renderSpace = (
    joined: string[],
    parents: Record<string, string[]> = {},
    chatRooms: string[] = [],
    sibling?: React.ReactNode
  ) => {
    const store = createStore();
    seedSidebarFolds(store, '@alice:example.org');
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: joined });
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map(Object.entries(parents).map(([id, ids]) => [id, new Set(ids)])),
      chatRooms,
    });
    const closedAtom = makeClosedNavCategoriesAtom('@alice:example.org');
    const element = () => (
      <Provider store={store}>
        <ClosedNavCategoriesProvider value={closedAtom}>
          <Space />
          {sibling}
        </ClosedNavCategoriesProvider>
      </Provider>
    );
    act(() => {
      renderer = create(element());
    });
    return { store, closedAtom, rerender: () => act(() => renderer!.update(element())) };
  };

  it.each([true, false])('sets the header action reach when canAdd is %s', (canAdd) => {
    const { space } = rooms.ids;
    if (canAdd) editableSpaces.add(space);
    renderSpace([space]);

    const className = canAdd ? SpaceHeaderPairedAction : SpaceHeaderLoneAction;
    const add = renderer!.root.findAllByProps({ 'data-nav-options': 'Add to garden' });
    expect(headerOptions().props.className).toBe(className);
    expect(add.map((node) => node.props.className)).toEqual(canAdd ? [className] : []);
    const classes = className.split(' ');
    expect(classes).toContain(canAdd ? PairedTouchTarget : LoneTouchTarget);
    expect(classes).not.toContain(canAdd ? LoneTouchTarget : PairedTouchTarget);
  });

  it('puts the Find anything field atop the list, and leaves it to the top bar on a phone', () => {
    const findFields = () =>
      renderer!.root.findAll(
        (node) => typeof node.type === 'string' && 'data-find-anything' in node.props
      );
    renderSpace([rooms.ids.space]);
    expect(findFields()).toHaveLength(1);
    act(() => renderer?.unmount());
    screen.size = 'Mobile';
    renderSpace([rooms.ids.space]);
    expect(findFields()).toHaveLength(0);
  });

  it('leaves Find anything to the custom titlebar on desktop', () => {
    vi.stubGlobal('mindroomDesktop', { customTitlebar: true });
    renderSpace([rooms.ids.space]);
    expect(renderer!.root.findAllByProps({ 'data-find-anything': true })).toHaveLength(0);
  });

  it('labels both page links for this space and selects only the matching scoped page', () => {
    const { space } = rooms.ids;
    const overviewPath = getSpaceLobbyPath(space);
    const threadsPath = getSpaceThreadsPath(space);
    focusRoute.pathname = overviewPath;
    const { rerender } = renderSpace([space]);
    const link = (href: string) => renderer!.root.findByProps({ href });
    const current = () =>
      [threadsPath, overviewPath].map((href) => link(href).props['aria-current']);

    expect(textOf(link(threadsPath)).trim()).toBe('All threads');
    expect(textOf(link(overviewPath)).trim()).toBe('Overview');
    expect(link(threadsPath).props).toMatchObject({
      'aria-label': 'All threads in garden',
      title: 'All threads in garden',
    });
    expect(link(overviewPath).props).toMatchObject({
      'aria-label': 'Overview of garden',
      title: 'Overview of garden',
    });
    expect(current()).toEqual([undefined, 'page']);

    focusRoute.pathname = threadsPath;
    rerender();
    expect(current()).toEqual(['page', undefined]);

    focusRoute.search = '?needsYouOutside=1';
    rerender();
    expect(current()).toEqual([undefined, undefined]);
  });

  it('lists joined rooms under the space route and marks nested sub-rooms', () => {
    const { space, joined, invited, left } = rooms.ids;
    renderSpace([space, joined], { [joined]: [space], [invited]: [space], [left]: [space] });

    const rendered = rows();
    expect(rendered.map((node) => node.props['data-row-room'])).toEqual([joined]);
    expect(rendered[0]?.props['data-link']).toBe(getSpaceRoomPath(space, joined));
    expect(rendered[0]?.props['data-space']).toBe(space);
    expect(rendered[0]?.props['data-sub-room']).toBeUndefined();
    const under = subRooms.renderRoom?.(rooms.of('!seedlings-trays:example.org'));
    expect(React.isValidElement<{ inBranch?: boolean }>(under) && under.props.inBranch).toBe(true);
  });

  it('renders sub-space sections, scopes unread updates to collapsed headers, and keeps one shortcut list', () => {
    const { space, joined, design, designReview, iconSketches, research, readingList, interviews } =
      rooms.ids;
    const { store, closedAtom, rerender } = renderSpace(
      [space, joined, design, designReview, iconSketches, research, readingList, interviews],
      {
        [joined]: [space],
        [design]: [space],
        [research]: [space],
        [designReview]: [design],
        [iconSketches]: [design],
        [readingList]: [research],
        [interviews]: [research],
      }
    );

    expect(sectionButtons().map((node) => node.props['data-category-id'])).toEqual([
      makeNavCategoryId(space, 'room'),
      makeNavCategoryId(space, 'subspace', design),
      makeNavCategoryId(space, 'subspace', research),
    ]);
    expect(spaceNameButtons().map(spaceNameText)).toEqual(['Design Team', 'Research Group']);
    expect(
      spaceNameButtons().every((node) => node.findAllByProps({ dir: 'auto' }).length > 0)
    ).toBe(true);
    expect(rowIds()).toEqual([joined, designReview, iconSketches, interviews, readingList]);
    expect(rows()[1]?.props['data-link']).toBe(getSpaceRoomPath(space, designReview));
    expect(rows()[1]?.props['data-space']).toBe(space);
    expect(shortcutCalls.at(-1)).toEqual([
      joined,
      designReview,
      iconSketches,
      interviews,
      readingList,
    ]);

    // Unread changes while expanded do not re-render Space.
    shortcutCalls.length = 0;
    act(() =>
      store.set(roomToUnreadAtom, {
        type: 'RESET',
        unreadInfos: [{ roomId: readingList, total: 2, highlight: 1 }],
      })
    );
    expect(shortcutCalls).toHaveLength(0);

    // Collapsing Research Group persists its category ID, hides its rooms, and shows the unread dot.
    const researchCategoryId = makeNavCategoryId(space, 'subspace', research);
    act(() => {
      sectionButtons()[2]!.props.onClick({
        currentTarget: { getAttribute: () => researchCategoryId },
      });
    });
    expect(store.get(closedAtom).has(researchCategoryId)).toBe(true);
    expect(rowIds()).toEqual([joined, designReview, iconSketches]);
    expect(sectionButtons()[2]!.props['data-closed']).toBe('true');
    expect(spaceNameButton('Research Group').props['aria-label']).toContain('Research Group');
    expect(unreadDots(spaceNameButton('Research Group'))).toHaveLength(1);
    expect(shortcutCalls).toEqual([[joined, designReview, iconSketches]]);

    // Unread changes while collapsed refresh only the collapsed header, not Space.
    shortcutCalls.length = 0;
    act(() => store.set(roomToUnreadAtom, { type: 'RESET', unreadInfos: [] }));
    expect(shortcutCalls).toHaveLength(0);
    expect(unreadDots(spaceNameButton('Research Group'))).toHaveLength(0);
    expect(spaceNameButton('Research Group').props['aria-label']).toBeUndefined();

    act(() =>
      store.set(roomToUnreadAtom, {
        type: 'RESET',
        unreadInfos: [{ roomId: readingList, total: 2, highlight: 1 }],
      })
    );
    expect(shortcutCalls).toHaveLength(0);
    expect(unreadDots(spaceNameButton('Research Group'))).toHaveLength(1);

    // Selecting the unread room keeps it visible under the collapsed header and clears the dot.
    focusRoute.pathname = getSpaceRoomPath(space, readingList);
    rerender();
    expect(rowIds()).toEqual([joined, designReview, iconSketches, readingList]);
    expect(unreadDots(spaceNameButton('Research Group'))).toHaveLength(0);
    expect(spaceNameButton('Research Group').props['aria-label']).toBeUndefined();
    expect(shortcutCalls).toEqual([[joined, designReview, iconSketches, readingList]]);
  });

  it('folds with the chevron but focuses with the name, preserving a valid current room on desktop', () => {
    const { space, design, designReview } = rooms.ids;
    focusRoute.pathname = getSpaceRoomPath(space, designReview);
    const { store, closedAtom, rerender } = renderSpace([space, design, designReview], {
      [design]: [space],
      [designReview]: [design],
    });
    const categoryId = makeNavCategoryId(space, 'subspace', design);
    const chevron = sectionButtons().find(
      (button) => button.props['data-category-id'] === categoryId
    )!;
    const name = spaceNameButton('Design Team');

    act(() => {
      chevron.props.onClick({ currentTarget: { getAttribute: () => categoryId } });
    });
    expect(store.get(closedAtom).has(categoryId)).toBe(true);
    expect(focusRoute.navigate).not.toHaveBeenCalled();
    expect(name.props['aria-expanded']).toBeUndefined();

    act(() => {
      name.props.onClick({ defaultPrevented: true });
    });
    expect(focusRoute.navigate).not.toHaveBeenCalled();
    act(() => {
      name.props.onClick({ defaultPrevented: false });
    });
    expect(focusRoute.navigate).toHaveBeenLastCalledWith(getSpaceRoomPath(design, designReview));
    expect(store.get(closedAtom).has(categoryId)).toBe(true);

    // On a phone the same action opens the new space's list rather than jumping into a room.
    screen.size = 'Mobile';
    rerender();
    act(() => {
      spaceNameButton('Design Team').props.onClick({ defaultPrevented: false });
    });
    expect(focusRoute.navigate).toHaveBeenLastCalledWith(getSpacePath(design));
    expect(store.get(closedAtom).has(categoryId)).toBe(true);
  });

  it('switches sort modes via Space Options while preserving saved custom order', async () => {
    const { space, joined, invited, design, designReview, iconSketches } = rooms.ids;
    storeRoomOrder({
      lists: {
        [space]: [joined, invited],
        '!unrelated:example.org': ['!other:example.org'],
      },
    });
    renderSpace([space, joined, invited, design, designReview, iconSketches], {
      [joined]: [space],
      [invited]: [space],
      [design]: [space],
      [designReview]: [design],
      [iconSketches]: [design],
    });
    // Legacy lists-only data resolves space to manual: seedlings (joined) before compost (invited).
    expect(rowIds()).toEqual([joined, invited, designReview, iconSketches]);

    // Switch Space to A to Z: compost (invited) sorts before seedlings (joined), lists stay intact.
    const aToZ = sortRadio(sortChoices(headerOptions()), 'A to Z');
    await act(async () => {
      aToZ.props.onClick();
    });
    expect(renderer!.root.findAllByProps({ 'data-nav-options': 'Sort rooms' })).toHaveLength(0);

    expect(setAccountData).toHaveBeenCalledWith('io.mindroom.room_order', {
      lists: {
        [space]: [joined, invited],
        '!unrelated:example.org': ['!other:example.org'],
      },
      modes: { [space]: 'name' },
    });
    expect(rowIds()).toEqual([invited, joined, designReview, iconSketches]);

    // Switching back to Custom order restores the preserved custom list without losing it.
    const custom = sortRadio(sortChoices(headerOptions()), 'Custom order');
    expect(textOf(custom)).toContain('Saved');
    await act(async () => {
      custom.props.onClick();
    });
    expect(rowIds()).toEqual([joined, invited, designReview, iconSketches]);
  });

  const makeSdkRoom = (roomId: string) => {
    const userId = '@alice:example.org';
    const sdk = createClient({
      baseUrl: 'https://example.org',
      userId,
      timelineSupport: true,
      fetchFn: () => Promise.reject(new Error('Unexpected Matrix request')),
    });
    vi.spyOn(sdk, 'supportsThreads').mockReturnValue(true);
    const room = new Room(roomId, sdk, userId, { timelineSupport: true });
    room.name = rooms.of(roomId).name;
    vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
    sdk.store.storeRoom(room);
    sdkRooms.set(roomId, room);
    room.on(RoomEvent.Timeline, (...args) => eventBus.emit(RoomEvent.Timeline, ...args));
    room.on(RoomEvent.Redaction, (...args) => eventBus.emit(RoomEvent.Redaction, ...args));
    room.on(RoomEvent.TimelineReset, (...args) => eventBus.emit(RoomEvent.TimelineReset, ...args));
    return room;
  };

  const message = (room: Room, ts: number, threadRoot?: string) =>
    new MatrixEvent({
      type: 'm.room.message',
      room_id: room.roomId,
      event_id: `$${ts}`,
      origin_server_ts: ts,
      sender: room.myUserId,
      content: {
        body: 'Hello',
        msgtype: 'm.text',
        ...(threadRoot && {
          'm.relates_to': { rel_type: RelationType.Thread, event_id: threadRoot },
        }),
      },
    });

  const addLive = (room: Room, ...events: MatrixEvent[]) =>
    room.addLiveEvents(events, { addToState: false });

  const rowsWithActivity = () =>
    rows().map((node) => [node.props['data-row-room'], node.props['data-activity-ts']]);

  it('catches up Recent order and row times for a live message before activity subscription', async () => {
    const { space, invited, joined } = rooms.ids;
    const compost = makeSdkRoom(invited);
    const seedlings = makeSdkRoom(joined);
    await addLive(compost, message(compost, 200));
    await addLive(seedlings, message(seedlings, 100));
    const liveMessage = message(seedlings, 300);
    const onTimeline = vi.fn();
    eventBus.once(RoomEvent.Timeline, onTimeline);

    function DeliverMessage() {
      useLayoutEffect(() => {
        // The sidebar has read its initial activity, but its passive listener has not run.
        seedlings.getUnfilteredTimelineSet().addLiveEvent(liveMessage, { addToState: false });
      }, []);
      return null;
    }

    storeRoomOrder({ modes: { [space]: 'recent' }, showTimes: true });
    focusRoute.pathname = getSpacePath(space);
    const { rerender } = renderSpace(
      [space, invited, joined],
      { [invited]: [space], [joined]: [space] },
      [],
      <DeliverMessage />
    );
    expect(onTimeline.mock.calls[0]?.[0]).toBe(liveMessage);
    const expected = [
      [joined, 300],
      [invited, 200],
    ];
    expect.soft(rowsWithActivity(), 'after subscription setup').toEqual(expected);
    focusRoute.pathname = getSpaceRoomPath(space, joined);
    focusRoute.key = 'room';
    rerender();
    expect.soft(rowsWithActivity(), 'after opening the room').toEqual(expected);
    focusRoute.pathname = getSpacePath(space);
    focusRoute.key = 'default';
    rerender();
    expect(rowsWithActivity(), 'after Back').toEqual(expected);
  });

  it('reuses A to Z row times across room open and Back, but reflects real SDK history and live replies', async () => {
    const { space, invited, joined } = rooms.ids;
    const compost = makeSdkRoom(invited);
    const seedlings = makeSdkRoom(joined);
    const root = message(seedlings, 1000);
    await addLive(seedlings, root);
    storeRoomOrder({ showTimes: true });
    const { rerender } = renderSpace([space, invited, joined], {
      [invited]: [space],
      [joined]: [space],
    });
    expect(rowsWithActivity()).toEqual([
      [invited, undefined],
      [joined, 1000],
    ]);

    const compostScans = vi.spyOn(compost, 'getThreads');
    const seedlingsScans = vi.spyOn(seedlings, 'getThreads');
    const select = (roomId?: string) => {
      focusRoute.pathname = roomId ? getSpaceRoomPath(space, roomId) : getSpacePath(space);
      rerender();
    };
    select(joined);
    expect(rows()[1]?.props['data-selected']).toBe('true');
    select();
    expect(rows()[1]?.props['data-selected']).toBeUndefined();
    expect(rowsWithActivity()).toEqual([
      [invited, undefined],
      [joined, 1000],
    ]);
    expect(compostScans).not.toHaveBeenCalled();
    expect(seedlingsScans).not.toHaveBeenCalled();

    await act(async () => addLive(seedlings, message(seedlings, 3000, root.getId())));
    expect(seedlings.getLiveTimeline().getEvents()).toEqual([root]);
    expect(compostScans).not.toHaveBeenCalled();
    expect(rowsWithActivity()).toEqual([
      [invited, undefined],
      [joined, 3000],
    ]);

    const older = message(compost, 700);
    await act(async () => {
      const timeline = compost.getLiveTimeline();
      timeline.getTimelineSet().addEventToTimeline(older, timeline, {
        toStartOfTimeline: true,
        addToState: false,
      });
    });
    expect(rowsWithActivity()).toEqual([
      [invited, 700],
      [joined, 3000],
    ]);
    await act(async () => {
      compost.getLiveTimeline().getTimelineSet().removeEvent(older.getId()!);
    });
    expect(rowsWithActivity()).toEqual([
      [invited, undefined],
      [joined, 3000],
    ]);

    // A replacement Room with the same ID must not reuse the old SDK object's timestamp.
    const replacement = makeSdkRoom(joined);
    await act(async () => {
      await addLive(replacement, message(replacement, 4000));
      eventBus.emit(ClientEvent.Room, replacement);
    });
    expect(rowsWithActivity()).toEqual([
      [invited, undefined],
      [joined, 4000],
    ]);

    const replacementScans = vi.spyOn(replacement, 'getThreads');
    const toggleTimes = headerOptions().find((node) => node.props.role === 'menuitemcheckbox');
    await act(async () => toggleTimes.props.onClick());
    await act(async () => addLive(replacement, message(replacement, 5000)));
    select(joined);
    select();
    expect(rowsWithActivity()).toEqual([
      [invited, undefined],
      [joined, undefined],
    ]);
    expect(replacementScans).not.toHaveBeenCalled();
    await act(async () => toggleTimes.props.onClick());
    expect(rowsWithActivity()).toEqual([
      [invited, undefined],
      [joined, 5000],
    ]);
  });

  it.each(['placed', 'bundled', 'pruned bundle', 'history segment', 'live backfill'] as const)(
    'refreshes row times and Recent order on Back after history reveals a reply redaction (%s)',
    async (placement) => {
      const { space, invited, joined } = rooms.ids;
      const compost = makeSdkRoom(invited);
      const seedlings = makeSdkRoom(joined);
      const root = message(seedlings, 100);
      const reply = message(seedlings, 300, root.getId());
      const fromHistoryPage = placement === 'history segment' || placement === 'live backfill';
      await act(async () => {
        await addLive(compost, message(compost, 200));
        if (placement === 'placed') {
          await seedlings.addLiveEvents([root, reply], { addToState: false, fromCache: true });
        } else {
          await addLive(seedlings, root);
          const title = message(seedlings, 350, root.getId());
          title.event.content = {
            ...title.getContent(),
            msgtype: 'm.notice',
            'io.mindroom.thread_summary': { version: 1, summary: 'Seedlings' },
          };
          const { hasServerSideSupport } = Thread;
          Thread.hasServerSideSupport = FeatureSupport.Stable;
          try {
            seedlings.processListedThreadRoots(
              [
                new MatrixEvent({
                  ...root.event,
                  unsigned: {
                    'm.relations': {
                      'm.thread': {
                        count: 2,
                        latest_event: title.event,
                        'io.mindroom.latest_reply': reply.event,
                      },
                    },
                  },
                }),
              ],
              false
            );
            expect(seedlings.getThread(root.getId()!)?.replyToEvent?.getId()).toBe(title.getId());
          } finally {
            Thread.hasServerSideSupport = hasServerSideSupport;
          }
        }
      });
      expect(seedlings.findEventById(reply.getId()!)).toBe(
        placement === 'placed' ? reply : undefined
      );

      storeRoomOrder({ modes: { [space]: 'recent' }, showTimes: true });
      focusRoute.pathname =
        placement === 'placed' ? getSpaceRoomPath(space, joined) : getSpacePath(space);
      const { rerender } = renderSpace([space, invited, joined], {
        [invited]: [space],
        [joined]: [space],
      });
      const before = [
        [joined, 300],
        [invited, 200],
      ];
      expect(rowsWithActivity()).toEqual(before);
      focusRoute.pathname = getSpaceRoomPath(space, joined);
      focusRoute.search = `?threadId=${encodeURIComponent(root.getId()!)}`;
      focusRoute.key = 'thread';
      await act(async () => rerender());
      expect(rows()[0]?.props['data-selected']).toBe('true');

      const onRedaction = vi.fn();
      seedlings.on(RoomEvent.Redaction, onRedaction);
      const redactionVersion = seedlings.redactionVersion;
      await act(async () => {
        const redactedBecause = {
          event_id: '$400',
          type: 'm.room.redaction',
          room_id: seedlings.roomId,
          sender: seedlings.myUserId,
          origin_server_ts: 400,
          redacts: reply.getId(),
          content: {},
          unsigned: {},
        };
        const redactedReply = {
          event_id: reply.getId()!,
          type: reply.getType(),
          room_id: seedlings.roomId,
          sender: seedlings.myUserId,
          origin_server_ts: reply.getTs(),
          content: {},
          unsigned: { redacted_because: redactedBecause },
        };
        if (placement === 'placed') {
          const mapHistoryEvent = createPreferLiveEventMapper(
            seedlings,
            seedlings.client.getEventMapper()
          );
          expect(mapHistoryEvent(redactedReply)).toBe(reply);
          expect(seedlings.findEventById(reply.getId()!)).toBe(reply);
        } else if (fromHistoryPage) {
          // The server-stripped reply no longer has its thread relation, so the room page places it.
          const timelineSet = seedlings.getUnfilteredTimelineSet();
          const live = timelineSet.getLiveTimeline();
          const edge = placement === 'history segment' ? timelineSet.addTimeline() : live;
          edge.setPaginationToken('older', Direction.Backward);
          vi.spyOn(seedlings.client, 'createMessagesRequest').mockResolvedValueOnce({
            start: 'older',
            chunk: [redactedReply],
          });
          const onTimeline = vi.fn();
          eventBus.once(RoomEvent.Timeline, onTimeline);
          await paginateRoomHistory(seedlings.client, seedlings, edge, true, 20, false);
          const target = seedlings.findEventById(redactedReply.event_id);
          expect(target?.isRedacted()).toBe(true);
          expect(target?.getContent()).toEqual({});
          expect(timelineSet.getTimelineForEvent(redactedReply.event_id)).toBe(edge);
          expect(onTimeline.mock.calls[0]?.[0]).toBe(target);
        } else if (placement === 'bundled') {
          // Standalone history recovery replays the cached tombstone without publishing it as live.
          seedlings.tryApplyRedaction(new MatrixEvent(redactedBecause), [], false);
          expect(seedlings.redactionVersion).toBe(redactionVersion);
          expect(seedlings.redactedBundledEdits.has(reply.getId()!)).toBe(true);
        } else {
          const bundledRoot = seedlings.getThread(root.getId()!)!.rootEvent!;
          const redactedBundleCount = seedlings.redactedBundledEdits.size;
          hydrateCachedEvents({
            room: seedlings,
            events: [bundledRoot, new MatrixEvent(redactedBecause)],
          });
          expect(seedlings.redactionVersion).toBe(redactionVersion);
          expect(seedlings.redactedBundledEdits.size).toBe(redactedBundleCount);
        }
      });
      expect(getRoomActivityTimestamp(seedlings)).toBe(100);
      expect(onRedaction).not.toHaveBeenCalled();
      if (!fromHistoryPage) expect(rowsWithActivity()).toEqual(before);

      const compostScans = vi.spyOn(compost, 'getThreads');
      if (placement !== 'placed') focusRoute.pathname = getSpacePath(space);
      focusRoute.search = '';
      focusRoute.key = 'default';
      rerender();
      expect(rowsWithActivity(), 'after Back').toEqual([
        [invited, 200],
        [joined, 100],
      ]);
      expect(compostScans).not.toHaveBeenCalled();
    }
  );

  it('only republishes sidebar activity when a streamed reply edit changes its timestamp contribution', async () => {
    const { space, invited, joined } = rooms.ids;
    const room = makeSdkRoom(joined);
    const sibling = makeSdkRoom(invited);
    const root = message(room, 100);
    const reply = message(room, 300, root.getId());
    const map = room.client.getEventMapper();
    const receive = (...events: MatrixEvent[]) =>
      addLive(room, ...events.map((event) => map(event.event)));
    await act(async () => {
      await addLive(sibling, message(sibling, 200));
      await receive(root, reply);
    });
    const target = room.findEventById(reply.getId()!)!;
    const updated = vi.fn();
    const newReply = vi.fn();
    const replaced = vi.fn();
    room.on(ThreadEvent.Update, updated);
    room.on(ThreadEvent.NewReply, newReply);
    room.client.on(MatrixEventEvent.Replaced, (event) => {
      replaced(event);
      eventBus.emit(MatrixEventEvent.Replaced, event);
    });

    storeRoomOrder({ modes: { [space]: 'recent' }, showTimes: true });
    renderSpace([space, invited, joined], { [invited]: [space], [joined]: [space] });
    const original = [
      [joined, 300],
      [invited, 200],
    ];
    expect(rowsWithActivity()).toEqual(original);
    shortcutCalls.length = 0;
    const siblingScans = vi.spyOn(sibling, 'getThreads');
    // The SDK looks up its synthetic receipt through getThreads, independently of activity.
    vi.spyOn(room, 'addLocalEchoReceipt').mockImplementation(() => {});
    const roomScans = vi.spyOn(room, 'getThreads');
    const replacement = (ts: number, content: Record<string, unknown>) =>
      new MatrixEvent({
        ...message(room, ts).event,
        content: {
          msgtype: 'm.text',
          body: '* edit',
          'm.new_content': content,
          'm.relates_to': { rel_type: RelationType.Replace, event_id: target.getId() },
        },
      });

    const streamText = async (ts: number) => {
      updated.mockClear();
      replaced.mockClear();
      const body = `Streaming ${ts}`;
      await act(async () => receive(replacement(ts, { msgtype: 'm.text', body })));
      expect(target.getContent().body).toBe(body);
      expect(replaced).toHaveBeenCalledExactlyOnceWith(target);
      expect(updated).toHaveBeenCalled();
      expect(newReply).not.toHaveBeenCalled();
    };
    for (const ts of [400, 500]) {
      await streamText(ts);
      expect(rowsWithActivity()).toEqual(original);
    }
    expect(shortcutCalls).toEqual([]);
    expect(roomScans).not.toHaveBeenCalled();

    await act(async () =>
      receive(
        replacement(600, {
          msgtype: 'm.notice',
          body: 'Seedlings',
          'io.mindroom.thread_summary': { version: 1, summary: 'Seedlings' },
        })
      )
    );
    expect(rowsWithActivity()).toEqual([
      [invited, 200],
      [joined, 100],
    ]);
    await act(async () =>
      receive(replacement(700, { msgtype: 'm.text', body: 'Back to a reply' }))
    );
    expect(rowsWithActivity()).toEqual(original);

    // A new top-level message wins while the same older reply is still streaming.
    await act(async () => receive(message(room, 800)));
    const afterMainMessage = [
      [joined, 800],
      [invited, 200],
    ];
    expect(rowsWithActivity()).toEqual(afterMainMessage);
    roomScans.mockClear();
    shortcutCalls.length = 0;
    await streamText(900);
    expect(rowsWithActivity()).toEqual(afterMainMessage);
    expect(shortcutCalls).toEqual([]);
    expect(roomScans).not.toHaveBeenCalled();
    expect(siblingScans).not.toHaveBeenCalled();
  });

  it('updates cached activity when decryption and viewer trust change whether a reply counts', async () => {
    const { space, joined } = rooms.ids;
    const room = makeSdkRoom(joined);
    const agent = '@helper:example.org';
    const encrypted = new MatrixEvent({
      ...message(room, 300).event,
      type: 'm.room.encrypted',
      sender: agent,
      content: { ciphertext: 'synthetic' },
    });
    encrypted.on(MatrixEventEvent.Decrypted, (event) => {
      eventBus.emit(MatrixEventEvent.Decrypted, event);
    });
    await addLive(room, message(room, 100), encrypted);
    storeRoomOrder({ showTimes: true });
    renderSpace([space, joined], { [joined]: [space] });
    expect(rowsWithActivity()).toEqual([[joined, 300]]);

    try {
      act(() => setKnownMindroomAgents(room.myUserId, new Set([agent])));
      expect(rowsWithActivity()).toEqual([[joined, 300]]);
      await act(async () => {
        await encrypted.attemptDecryption({
          decryptEvent: async () => ({
            clearEvent: {
              type: 'm.room.message',
              content: {
                msgtype: 'm.text',
                body: 'Scheduled wake',
                'io.mindroom.silent_scheduled': true,
              },
            },
          }),
        } as never);
      });
      expect(rowsWithActivity()).toEqual([[joined, 100]]);
      act(() => setKnownMindroomAgents(room.myUserId, new Set()));
      expect(rowsWithActivity()).toEqual([[joined, 300]]);
    } finally {
      act(() => setKnownMindroomAgents(room.myUserId, new Set()));
    }
  });

  it('uses detached reply activity for Recent order and the retained descendant row', async () => {
    const { space, design, designReview, research, readingList, interviews, nestedSub } = rooms.ids;
    const reading = makeSdkRoom(readingList);
    const interview = makeSdkRoom(interviews);
    const child = makeSdkRoom(nestedSub);
    const root = message(child, 200);
    await addLive(reading, message(reading, 100));
    await addLive(interview, message(interview, 200));
    await addLive(child, root);
    storeRoomOrder({ modes: { [space]: 'recent' }, showTimes: true });
    const { store, closedAtom, rerender } = renderSpace(
      [space, design, designReview, research, readingList, interviews, nestedSub],
      {
        [design]: [space],
        [designReview]: [design],
        [research]: [design],
        [readingList]: [research],
        [interviews]: [research],
        [nestedSub]: [readingList],
      },
      [readingList]
    );
    expect(rowsWithActivity()).toEqual([
      [designReview, undefined],
      [interviews, 200],
      [readingList, 100],
      [nestedSub, 200],
    ]);
    const branch = makeSubRoomCategoryId(readingList);
    act(() => store.set(closedAtom, { type: 'PUT', categoryId: branch }));
    expect(shortcutCalls.at(-1)).toEqual([designReview, interviews, readingList]);

    const { hasServerSideSupport } = Thread;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    try {
      const listedReply = message(child, 300, root.getId());
      const listedRoot = {
        ...root.event,
        unsigned: {
          'm.relations': {
            'm.thread': {
              latest_event: listedReply.event,
              count: 1,
              current_user_participated: false,
            },
          },
        },
      };
      await act(async () => child.processListedThreadRoots([new MatrixEvent(listedRoot)], false));
      const thread = child.getThread(root.getId()!);
      expect(thread?.replyToEvent?.getId()).toBe(listedReply.getId());
      expect(thread?.events.map((event) => event.getId())).not.toContain(listedReply.getId());
      expect(rowsWithActivity()).toEqual([
        [designReview, undefined],
        [readingList, 100],
        [interviews, 200],
      ]);

      // A folded branch and a folded ancestor Space both retain the selected descendant's own time.
      focusRoute.pathname = getSpaceRoomPath(space, nestedSub);
      const scans = vi.spyOn(child, 'getThreads');
      rerender();
      expect(rowsWithActivity()).toContainEqual([nestedSub, 300]);
      const designCategory = makeNavCategoryId(space, 'subspace', design);
      act(() => store.set(closedAtom, { type: 'PUT', categoryId: designCategory }));
      expect(rowsWithActivity()).toEqual([[nestedSub, 300]]);
      expect(shortcutCalls.at(-1)).toEqual([nestedSub]);
      expect(scans).not.toHaveBeenCalled();

      const redaction = new MatrixEvent({
        ...message(child, 400).event,
        type: 'm.room.redaction',
        redacts: listedReply.getId(),
        content: {},
      });
      await act(async () => addLive(child, redaction));
      expect(thread?.replyToEvent?.isRedacted()).toBe(true);
      expect(rowsWithActivity()).toEqual([[nestedSub, 200]]);

      act(() => store.set(closedAtom, { type: 'DELETE', categoryId: designCategory }));
      expect(rowsWithActivity()).toEqual([
        [designReview, undefined],
        [interviews, 200],
        [readingList, 100],
        [nestedSub, 200],
      ]);
    } finally {
      Thread.hasServerSideSupport = hasServerSideSupport;
    }
  });

  it('sorts by Recent activity with sub-room lifting, live timeline updates ignoring edits/backfill, and sub-space overrides', async () => {
    const { space, joined, invited, nestedSub, design, designReview, iconSketches } = rooms.ids;
    activityByRoom.set(invited, 2000);
    activityByRoom.set(joined, 1000);
    activityByRoom.set(nestedSub, 5000); // Newer sub-room lifts joined above invited.
    activityByRoom.set(designReview, 1500);
    activityByRoom.set(iconSketches, 4000);

    renderSpace([space, joined, invited, nestedSub, design, designReview, iconSketches], {
      [joined]: [space],
      [invited]: [space],
      [nestedSub]: [joined],
      [design]: [space],
      [designReview]: [design],
      [iconSketches]: [design],
    });
    expect(eventBus.listenerCount(RoomEvent.Timeline)).toBe(0);

    // Enable Show activity times and switch to Recent activity via Space Options.
    const showTimesRow = headerOptions().find((node) => node.props.role === 'menuitemcheckbox');
    await act(async () => {
      showTimesRow.props.onClick();
    });
    const recentItem = sortRadio(sortChoices(headerOptions()), 'Recent activity');
    await act(async () => {
      recentItem.props.onClick();
    });

    expect(rowIds()).toEqual([joined, invited, iconSketches, designReview]);
    expect(
      renderer!.root.findByProps({ 'data-sortable-list': space }).props['data-reorder-disabled']
    ).toBe('true');
    expect(
      renderer!.root.findByProps({ 'data-sortable-list': design }).props['data-reorder-disabled']
    ).toBe('true');
    expect(
      rows().find((node) => node.props['data-row-room'] === invited)!.props['data-activity-ts']
    ).toBe(2000);
    expect(eventBus.listenerCount(RoomEvent.Timeline)).toBe(1);

    // Backfill, non-live events, m.replace edits, and state events do NOT move invited above joined.
    activityByRoom.set(invited, 9000);
    const emitTimeline = (opts: {
      type?: string;
      stateKey?: string;
      replace?: boolean;
      backfill?: boolean;
      live?: boolean;
    }) => {
      const event = {
        getType: () => opts.type ?? 'm.room.message',
        getContent: () => ({}),
        getStateKey: () => opts.stateKey,
        getRelation: () => (opts.replace ? { rel_type: RelationType.Replace } : null),
        isRedacted: () => false,
      };
      act(() => {
        eventBus.emit(RoomEvent.Timeline, event, rooms.of(invited), Boolean(opts.backfill), false, {
          liveEvent: opts.live ?? true,
        });
      });
    };
    emitTimeline({ backfill: true });
    emitTimeline({ live: false });
    emitTimeline({ replace: true });
    emitTimeline({ type: 'com.example.room_features', stateKey: '' });
    expect(rowIds()).toEqual([joined, invited, iconSketches, designReview]);

    // Real live message moves invited above joined.
    emitTimeline({ live: true });
    expect(rowIds()).toEqual([invited, joined, iconSketches, designReview]);

    // Open sub-space Design Team options menu: Match space (Recent) is checked.
    const openDesignOptions = () => {
      const btn = renderer!.root.find(
        (node) => node.type === 'button' && node.props['aria-label'] === 'Design Team options'
      );
      act(() => {
        btn.props.onClick({
          nativeEvent: { pointerType: 'mouse' },
          currentTarget: { getBoundingClientRect: () => ({ x: 0, y: 0, width: 24, height: 24 }) },
        });
      });
    };
    const subMenu = () => renderer!.root.findByProps({ 'data-popout': true });
    openDesignOptions();
    const matchSpaceRadio = sortRadio(sortChoices(subMenu()), 'Match space (Recent)');
    expect(matchSpaceRadio.props['aria-checked']).toBe(true);

    // The override changes only Design Team's sort, not its activity times.
    expect(
      subMenu().find((node) => node.type === 'div' && node.props.role === 'menuitemcheckbox').props[
        'aria-checked'
      ]
    ).toBe(true);
    const subAToZ = sortRadio(subMenu(), 'A to Z');
    await act(async () => {
      subAToZ.props.onClick();
    });

    expect(rowIds()).toEqual([invited, joined, designReview, iconSketches]);
    expect(
      renderer!.root.findByProps({ 'data-sortable-list': design }).props['data-reorder-disabled']
    ).toBe('false');
    expect(
      rows().find((node) => node.props['data-row-room'] === designReview)!.props['data-activity-ts']
    ).toBe(1500);
    expect(
      rows().find((node) => node.props['data-row-room'] === invited)!.props['data-activity-ts']
    ).toBe(9000);

    // Reset Design Team back via "Match space (Recent)".
    openDesignOptions();
    const resetMatch = sortRadio(sortChoices(subMenu()), 'Match space (Recent)');
    expect(resetMatch.props['aria-checked']).toBe(false);
    await act(async () => {
      resetMatch.props.onClick();
    });

    expect(rowIds()).toEqual([invited, joined, iconSketches, designReview]);
    expect(
      rows().find((node) => node.props['data-row-room'] === iconSketches)!.props['data-activity-ts']
    ).toBe(4000);

    await act(async () => {
      showTimesRow.props.onClick();
    });
    expect(rows().every((node) => node.props['data-activity-ts'] === undefined)).toBe(true);
  });

  it('inherits sort mode and uses global activity times when viewing a sub-space standalone', () => {
    const { space, design, designReview, iconSketches } = rooms.ids;
    activeSpace.roomId = design;
    storeRoomOrder({
      modes: { [space]: 'recent' },
      showTimes: true,
    });
    activityByRoom.set(designReview, 1000);
    activityByRoom.set(iconSketches, 4000);

    renderSpace([space, design, designReview, iconSketches], {
      [design]: [space],
      [designReview]: [design],
      [iconSketches]: [design],
    });

    expect(rowIds()).toEqual([iconSketches, designReview]);
    expect(
      rows().find((node) => node.props['data-row-room'] === iconSketches)!.props['data-activity-ts']
    ).toBe(4000);
    const options = sortChoices(headerOptions());
    expect(sortRadio(options, 'Match space (Recent)').props['aria-checked']).toBe(true);
    const showTimes = options.find((node) => node.props.role === 'menuitemcheckbox');
    expect(showTimes.props['aria-checked']).toBe(true);
  });

  it('inherits sort mode across a hidden empty organizer and shows global activity times', () => {
    const { space, organizer, research, readingList, interviews } = rooms.ids;
    // Organizer is empty and non-editable (hidden from rendered sections), while Research sits under it.
    storeRoomOrder({
      modes: { [space]: 'recent' },
      showTimes: true,
    });
    // A to Z order in research: Field Interviews, Reading List. Recent order reverses them.
    activityByRoom.set(interviews, 1000);
    activityByRoom.set(readingList, 5000);

    renderSpace([space, organizer, research, readingList, interviews], {
      [organizer]: [space],
      [research]: [organizer],
      [readingList]: [research],
      [interviews]: [research],
    });

    // Organizer is hidden, yet Research inherits Recent and shows the global activity times.
    expect(spaceNameButtons().map(spaceNameText)).toEqual(['Research Group']);
    expect(rowIds()).toEqual([readingList, interviews]);
    expect(
      renderer!.root.findByProps({ 'data-sortable-list': research }).props['data-reorder-disabled']
    ).toBe('true');
    expect(
      rows().find((node) => node.props['data-row-room'] === readingList)!.props['data-activity-ts']
    ).toBe(5000);
  });

  it('shows editable empty sub-spaces, reacts to power-level changes, nests sub-spaces, and keeps headers mounted across toggles', () => {
    const { space, joined, organizer, design, designReview, research, readingList } = rooms.ids;
    const { store, rerender } = renderSpace(
      [space, joined, organizer, design, designReview, research, readingList],
      {
        [joined]: [space],
        [organizer]: [space],
        [design]: [space],
        [research]: [organizer],
        [designReview]: [design],
        [readingList]: [research],
      }
    );

    const organizerCategoryId = makeNavCategoryId(space, 'subspace', organizer);
    const researchCategoryId = makeNavCategoryId(space, 'subspace', research);

    // Non-editable empty organizer is hidden without hiding its populated child Research Group.
    expect(sectionButtons().map((node) => node.props['data-category-id'])).toEqual([
      makeNavCategoryId(space, 'room'),
      makeNavCategoryId(space, 'subspace', design),
      researchCategoryId,
    ]);

    // Granting m.space.child permission on the organizer via RoomPowerLevels reveals it immediately.
    editableSpaces.add(organizer);
    act(() => {
      eventBus.emit(RoomStateEvent.Events, {
        getType: () => 'm.room.power_levels',
        getRoomId: () => organizer,
      });
    });
    expect(sectionButtons().map((node) => node.props['data-category-id'])).toEqual([
      makeNavCategoryId(space, 'room'),
      makeNavCategoryId(space, 'subspace', design),
      organizerCategoryId,
      researchCategoryId,
    ]);
    const headingLevelOf = (categoryId: string) =>
      renderer!.root
        .findAll(
          (node) => typeof node.type === 'string' && 'data-nav-category-header' in node.props
        )
        .find(
          (header) =>
            header.findAll(
              (child) => child.type === 'button' && child.props['data-category-id'] === categoryId
            ).length > 0
        )?.props['aria-level'];
    expect(headingLevelOf(organizerCategoryId)).toBe(3);
    expect(headingLevelOf(researchCategoryId)).toBe(4);

    // Unread updates while Research Group is expanded do not re-render its header button.
    const rendersBeforeExpandedUnread = categoryButtonStats.renders.get(researchCategoryId) ?? 0;
    act(() =>
      store.set(roomToUnreadAtom, {
        type: 'RESET',
        unreadInfos: [{ roomId: readingList, total: 1, highlight: 0 }],
      })
    );
    expect(categoryButtonStats.renders.get(researchCategoryId)).toBe(rendersBeforeExpandedUnread);

    // Collapsing and re-expanding keeps the same button mounted (preserving keyboard focus).
    const researchButton = () =>
      sectionButtons().find((node) => node.props['data-category-id'] === researchCategoryId)!;
    const mountsBeforeToggle = categoryButtonStats.mounts.get(researchCategoryId) ?? 0;
    const unmountsBeforeToggle = categoryButtonStats.unmounts.get(researchCategoryId) ?? 0;
    act(() => {
      researchButton().props.onClick({ currentTarget: { getAttribute: () => researchCategoryId } });
    });
    expect(categoryButtonStats.mounts.get(researchCategoryId)).toBe(mountsBeforeToggle);
    expect(categoryButtonStats.unmounts.get(researchCategoryId) ?? 0).toBe(unmountsBeforeToggle);

    // While collapsed with unread, an unrelated unread update does not re-render this header.
    const rendersWhileCollapsed = categoryButtonStats.renders.get(researchCategoryId) ?? 0;
    act(() =>
      store.set(roomToUnreadAtom, {
        type: 'RESET',
        unreadInfos: [
          { roomId: readingList, total: 1, highlight: 0 },
          { roomId: designReview, total: 3, highlight: 0 },
        ],
      })
    );
    expect(categoryButtonStats.renders.get(researchCategoryId)).toBe(rendersWhileCollapsed);

    act(() => {
      researchButton().props.onClick({ currentTarget: { getAttribute: () => researchCategoryId } });
    });
    expect(categoryButtonStats.mounts.get(researchCategoryId)).toBe(mountsBeforeToggle);
    expect(categoryButtonStats.unmounts.get(researchCategoryId) ?? 0).toBe(unmountsBeforeToggle);

    // Collapsing the parent organizer hides nested Research Group headers, rolls up its unread
    // dot, and keeps only the active descendant room row visible (preserving its owning space).
    const organizerButton = () =>
      sectionButtons().find((node) => node.props['data-category-id'] === organizerCategoryId)!;
    act(() => {
      organizerButton().props.onClick({
        currentTarget: { getAttribute: () => organizerCategoryId },
      });
    });
    expect(sectionButtons().map((node) => node.props['data-category-id'])).toEqual([
      makeNavCategoryId(space, 'room'),
      makeNavCategoryId(space, 'subspace', design),
      organizerCategoryId,
    ]);
    expect(rowIds()).toEqual([joined, designReview]);
    expect(shortcutCalls.at(-1)).toEqual([joined, designReview]);
    expect(unreadDots(spaceNameButton(rooms.of(organizer).name))).toHaveLength(1);

    focusRoute.pathname = getSpaceRoomPath(space, readingList);
    rerender();
    expect(sectionButtons().map((node) => node.props['data-category-id'])).toEqual([
      makeNavCategoryId(space, 'room'),
      makeNavCategoryId(space, 'subspace', design),
      organizerCategoryId,
    ]);
    expect(rowIds()).toEqual([joined, designReview, readingList]);
    const retainedRow = rows().find((node) => node.props['data-row-room'] === readingList)!;
    expect(retainedRow.props['data-remove-from-space']).toBe(research);
    expect(retainedRow.props['data-selected']).toBe('true');
    // Retained descendant row renders as a plain non-draggable RoomNavItem (not inside a
    // SortableRoomList), so dragging and releasing it cannot trigger onMoveRoom into organizer.
    expect(retainedRow.props['data-static-row']).toBe(true);
    expect(retainedRow.props['data-sortable-row']).toBeUndefined();
    expect(
      renderer!.root.findAll(
        (node) =>
          typeof node.type === 'string' &&
          'data-sortable-list' in node.props &&
          node.findAll(
            (child) =>
              typeof child.type === 'string' && child.props['data-row-room'] === readingList
          ).length > 0
      )
    ).toHaveLength(0);
    expect(
      renderer!.root.findAll(
        (node) =>
          typeof node.type === 'string' &&
          (node.props['data-sortable-list'] === organizer ||
            node.props['data-sortable-list'] === research)
      )
    ).toHaveLength(0);
    expect(shortcutCalls.at(-1)).toEqual([joined, designReview, readingList]);
    expect(unreadDots(spaceNameButton(rooms.of(organizer).name))).toHaveLength(0);

    // Expanding the parent restores nested Research Group and its sortable room row cleanly.
    act(() => {
      organizerButton().props.onClick({
        currentTarget: { getAttribute: () => organizerCategoryId },
      });
    });
    expect(sectionButtons().map((node) => node.props['data-category-id'])).toEqual([
      makeNavCategoryId(space, 'room'),
      makeNavCategoryId(space, 'subspace', design),
      organizerCategoryId,
      researchCategoryId,
    ]);
    expect(rowIds()).toEqual([joined, designReview, readingList]);
    const expandedRow = rows().find((node) => node.props['data-row-room'] === readingList)!;
    expect(expandedRow.props['data-sortable-row']).toBe(true);
    expect(expandedRow.props['data-static-row']).toBeUndefined();

    // Collapsing again after selection moves elsewhere hides the descendant row completely.
    focusRoute.pathname = getSpacePath(space);
    rerender();
    act(() => {
      organizerButton().props.onClick({
        currentTarget: { getAttribute: () => organizerCategoryId },
      });
    });
    expect(sectionButtons().map((node) => node.props['data-category-id'])).toEqual([
      makeNavCategoryId(space, 'room'),
      makeNavCategoryId(space, 'subspace', design),
      organizerCategoryId,
    ]);
    expect(rowIds()).toEqual([joined, designReview]);
  });

  it('validates cross-section moves, calls moveSpaceRoom, guards in-flight moves, and appends only to manual targets', async () => {
    const { space, joined, design, designReview, iconSketches, research, readingList, nestedSub } =
      rooms.ids;
    editableSpaces.add(space);
    editableSpaces.add(design);
    editableSpaces.add(research);
    const archivedDesignRoom = '!archived-design:example.org';
    storeRoomOrder({
      lists: {
        [design]: [iconSketches, archivedDesignRoom, designReview],
      },
    });
    renderSpace(
      [space, joined, design, designReview, iconSketches, research, readingList, nestedSub],
      {
        [joined]: [space],
        [design]: [space],
        [research]: [space],
        [designReview]: [design],
        [iconSketches]: [design],
        [readingList]: [research],
        [nestedSub]: [joined],
      }
    );

    expect(dragGroup.canMoveRoom?.(space, design, joined)).toBe(true);
    expect(dragGroup.canMoveRoom?.(space, space, joined)).toBe(false);
    // Nested chat sub-room is not a direct child of space -> blocked.
    expect(dragGroup.canMoveRoom?.(space, design, nestedSub)).toBe(false);
    // Target space without m.space.child permission -> blocked.
    expect(dragGroup.canMoveRoom?.(space, rooms.ids.organizer, joined)).toBe(false);

    // Moving into an A-Z target (research) calls moveSpaceRoom and leaves account data untouched.
    await act(async () => {
      await dragGroup.onMoveRoom?.(space, research, joined);
    });
    expect(moveSpaceRoomMock).toHaveBeenCalledTimes(1);
    expect(moveSpaceRoomMock).toHaveBeenCalledWith(
      client,
      space,
      expect.objectContaining({ roomId: research }),
      joined
    );
    expect(setAccountData).not.toHaveBeenCalled();

    // Moving into a manually ordered target (design) preserves hidden/archived saved IDs and
    // appends the moved room once.
    moveSpaceRoomMock.mockClear();
    let resolveMove!: () => void;
    moveSpaceRoomMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveMove = resolve;
        })
    );

    let firstMove!: Promise<void>;
    act(() => {
      firstMove = Promise.resolve(dragGroup.onMoveRoom?.(space, design, joined));
    });
    // While in flight, overlapping moves of the same room are blocked.
    expect(dragGroup.canMoveRoom?.(space, design, joined)).toBe(false);
    await act(async () => {
      await dragGroup.onMoveRoom?.(space, design, joined);
    });
    expect(moveSpaceRoomMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveMove();
      await firstMove;
    });
    expect(setAccountData).toHaveBeenCalledTimes(1);
    expect(setAccountData).toHaveBeenCalledWith('io.mindroom.room_order', {
      lists: {
        [design]: [iconSketches, archivedDesignRoom, designReview, joined],
      },
    });
    expect(dragGroup.canMoveRoom?.(space, design, joined)).toBe(true);
  });

  it('gates header + and section + actions by permission and keeps root Rooms + rooms-only', () => {
    const { space, joined, design, designReview } = rooms.ids;

    // Non-editable space and sub-space: no header + button, no section + buttons, sub-space still has options.
    renderSpace([space, joined, design, designReview], {
      [joined]: [space],
      [design]: [space],
      [designReview]: [design],
    });
    expect(
      renderer!.root.findAll(
        (node) =>
          typeof node.type === 'string' && node.props['data-nav-options'] === 'Add to garden'
      )
    ).toHaveLength(0);
    expect(
      renderer!.root.findAll(
        (node) => node.type === 'button' && node.props['aria-label'] === 'Add to Rooms'
      )
    ).toHaveLength(0);
    expect(
      renderer!.root.findAll(
        (node) => node.type === 'button' && node.props['aria-label'] === 'Add to Design Team'
      )
    ).toHaveLength(0);
    expect(
      renderer!.root.findAll(
        (node) => node.type === 'button' && node.props['aria-label'] === 'Design Team options'
      )
    ).toHaveLength(1);

    // Editable root and sub-space: header +, root Rooms + (rooms-only), and sub-space + (all 4 add actions).
    act(() => renderer!.unmount());
    editableSpaces.add(space);
    editableSpaces.add(design);
    renderSpace([space, joined, design, designReview], {
      [joined]: [space],
      [design]: [space],
      [designReview]: [design],
    });

    // Space Options includes the folded Add entries and keeps the direct + shortcut.
    const headerOptionsMenu = headerOptions();
    const headerOptionsEntries = menuEntryLabels(headerOptionsMenu);
    expect(headerOptionsEntries).not.toContain('New Room');
    expect(headerOptionsEntries).toContain('Space Settings');
    act(() => {
      headerOptionsMenu
        .find((node) => node.type === 'button' && textOf(node).trim() === 'Add to space')
        .props.onClick();
    });
    expect(headerOptionsMenu.findByProps({ 'data-menu-entry': 'New Room' })).toBeDefined();

    // Top-level room rows receive removeFromSpaceId for their own section; sub-room rows do not.
    const joinedRow = renderer!.root.find((node) => node.props['data-row-room'] === joined);
    const designReviewRow = renderer!.root.find(
      (node) => node.props['data-row-room'] === designReview
    );
    expect(joinedRow.props['data-remove-from-space']).toBe(space);
    expect(designReviewRow.props['data-remove-from-space']).toBe(design);
    const subRoomEl = subRooms.renderRoom?.(rooms.of(designReview)) as
      React.ReactElement<{ removeFromSpaceId?: string; inBranch?: boolean }> | undefined;
    expect(subRoomEl?.props.inBranch).toBe(true);
    expect(subRoomEl?.props.removeFromSpaceId).toBeUndefined();

    const headerAddMenu = renderer!.root.find(
      (node) => typeof node.type === 'string' && node.props['data-nav-options'] === 'Add to garden'
    );
    const headerAddEntries = menuEntryLabels(headerAddMenu);
    expect(headerAddEntries).toEqual([
      'New Room',
      'Add Existing Room',
      'New Sub-space',
      'Add Existing Sub-space',
    ]);
    act(() => {
      headerAddMenu
        .find((node) => node.type === 'button' && node.props['data-menu-entry'] === 'New Room')
        .props.onClick();
    });
    expect(openCreateRoomMock).toHaveBeenCalledWith(space);

    // Root Rooms section + opens only the 2 room entries.
    const roomsAddButton = renderer!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Add to Rooms'
    );
    const rect = { x: 0, y: 0, width: 24, height: 24 };
    act(() => {
      roomsAddButton.props.onClick({ currentTarget: { getBoundingClientRect: () => rect } });
    });
    const roomsPopout = renderer!.root.find(
      (node) => typeof node.type === 'string' && 'data-popout' in node.props
    );
    const roomsAddEntries = menuEntryLabels(roomsPopout);
    expect(roomsAddEntries).toEqual(['New Room', 'Add Existing Room']);

    // Sub-space + opens all 4 entries targeting that sub-space.
    const designAddButton = renderer!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Add to Design Team'
    );
    act(() => {
      designAddButton.props.onClick({ currentTarget: { getBoundingClientRect: () => rect } });
    });
    const popouts = renderer!.root.findAll(
      (node) => typeof node.type === 'string' && 'data-popout' in node.props
    );
    const designPopout = popouts[popouts.length - 1]!;
    const designAddEntries = menuEntryLabels(designPopout);
    expect(designAddEntries).toEqual([
      'New Room',
      'Add Existing Room',
      'New Sub-space',
      'Add Existing Sub-space',
    ]);
    act(() => {
      designPopout
        .find((node) => node.type === 'button' && node.props['data-menu-entry'] === 'New Sub-space')
        .props.onClick();
    });
    expect(openCreateSpaceMock).toHaveBeenCalledWith(design);
  });

  it('closes an already open section + menu when edit permission is revoked', () => {
    const { space, design, designReview } = rooms.ids;
    editableSpaces.add(design);
    const { rerender } = renderSpace([space, design, designReview], {
      [design]: [space],
      [designReview]: [design],
    });
    const addButton = renderer!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Add to Design Team'
    );
    const rect = { x: 0, y: 0, width: 24, height: 24 };
    act(() => {
      addButton.props.onClick({ currentTarget: { getBoundingClientRect: () => rect } });
    });
    expect(
      renderer!.root
        .findByProps({ 'data-popout': true })
        .findByProps({ 'data-menu-entry': 'New Room' })
    ).toBeDefined();
    editableSpaces.delete(design);
    rerender();
    expect(renderer!.root.findAllByProps({ 'data-popout': true })).toHaveLength(0);
    editableSpaces.add(design);
    rerender();
    expect(renderer!.root.findAllByProps({ 'data-popout': true })).toHaveLength(0);
  });

  it('targets the immediate nested parent space in sub-space Remove from menu', () => {
    const { space, joined, organizer, research, readingList } = rooms.ids;
    editableSpaces.add(space);
    editableSpaces.add(organizer);
    editableSpaces.add(research);
    renderSpace([space, joined, organizer, research, readingList], {
      [joined]: [space],
      [organizer]: [space],
      [research]: [organizer],
      [readingList]: [research],
    });

    const researchOptionsButton = renderer!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Research Group options'
    );
    const rect = { x: 0, y: 0, width: 24, height: 24 };
    act(() => {
      researchOptionsButton.props.onClick({
        currentTarget: { getBoundingClientRect: () => rect },
      });
    });

    const popout = renderer!.root.find(
      (node) => typeof node.type === 'string' && 'data-popout' in node.props
    );
    const removeEntry = popout.find(
      (node) => node.type === 'button' && node.props['data-menu-entry'] === 'Remove from Operations'
    );
    act(() => {
      removeEntry.props.onClick();
    });
    expect(removeSpaceChildMock).toHaveBeenCalledTimes(1);
    expect(removeSpaceChildMock).toHaveBeenCalledWith(client, organizer, research);

    // When the immediate parent (Operations) is NOT editable (even if root is editable),
    // Remove from Operations is hidden.
    act(() => renderer!.unmount());
    editableSpaces.delete(organizer);
    renderSpace([space, joined, organizer, research, readingList], {
      [joined]: [space],
      [organizer]: [space],
      [research]: [organizer],
      [readingList]: [research],
    });
    const researchOptionsReadonlyParent = renderer!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Research Group options'
    );
    act(() => {
      researchOptionsReadonlyParent.props.onClick({
        currentTarget: { getBoundingClientRect: () => rect },
      });
    });
    const readonlyPopout = renderer!.root.find(
      (node) => typeof node.type === 'string' && 'data-popout' in node.props
    );
    expect(
      readonlyPopout.findAll(
        (node) =>
          node.type === 'button' &&
          typeof node.props['data-menu-entry'] === 'string' &&
          node.props['data-menu-entry'].startsWith('Remove from')
      )
    ).toHaveLength(0);
  });

  it('opens the same space menu by right-click, mouse, and touch, but root Rooms stays add-only', () => {
    const { space, joined, organizer, design, designReview } = rooms.ids;
    editableSpaces.add(organizer);
    editableSpaces.add(design);
    renderSpace([space, joined, organizer, design, designReview], {
      [joined]: [space],
      [organizer]: [space],
      [design]: [space],
      [designReview]: [design],
    });

    const headers = renderer!.root.findAll(
      (node) => typeof node.type === 'string' && 'data-nav-category-header' in node.props
    );
    // Root Rooms is NOT editable here -> no onContextMenu handler attached.
    expect(headers[0]!.props.onContextMenu).toBeUndefined();

    // Right-clicking Design Team header opens its sub-space options menu.
    const preventDefault = vi.fn();
    const target = document.createElement('div');
    act(() => {
      headers[1]!.props.onContextMenu({
        preventDefault,
        target,
        currentTarget: target,
        clientX: 40,
        clientY: 80,
        nativeEvent: { pointerType: 'mouse' },
      });
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    const popout = () => renderer!.root.findByProps({ 'data-popout': true });
    const checkSpaceMenu = () => {
      expect(
        popout().findByProps({ 'aria-label': 'Design Team options', role: 'menu' })
      ).toBeDefined();
      const disclosure = popout().find(
        (node) => node.type === 'button' && textOf(node).trim() === 'Add to space'
      );
      expect(disclosure.props['aria-expanded']).toBe(false);
      expect(popout().findAllByProps({ 'data-menu-entry': 'New Room' })).toHaveLength(0);
      act(() => {
        disclosure.props.onClick();
      });
      for (const label of ['New Room', 'Space Settings', 'Leave Space']) {
        expect(popout().findByProps({ 'data-menu-entry': label })).toBeDefined();
      }
      act(() => {
        popout().findByProps({ 'data-menu-entry': 'Space overview' }).props.onClick();
      });
    };
    checkSpaceMenu();

    const optionsButton = renderer!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Design Team options'
    );
    const rect = { x: 0, y: 0, width: 24, height: 24 };
    for (const pointerType of ['mouse', 'touch']) {
      act(() => {
        optionsButton.props.onClick({
          currentTarget: { getBoundingClientRect: () => rect },
          nativeEvent: { pointerType },
        });
      });
      checkSpaceMenu();
    }

    // Making root space editable enables right-click on root Rooms header (rooms-only Add menu).
    act(() => renderer!.unmount());
    editableSpaces.add(space);
    renderSpace([space, joined, organizer, design, designReview], {
      [joined]: [space],
      [organizer]: [space],
      [design]: [space],
      [designReview]: [design],
    });
    const editableHeaders = renderer!.root.findAll(
      (node) => typeof node.type === 'string' && 'data-nav-category-header' in node.props
    );
    const preventRoot = vi.fn();
    act(() => {
      editableHeaders[0]!.props.onContextMenu({
        preventDefault: preventRoot,
        target,
        currentTarget: target,
        clientX: 20,
        clientY: 30,
        nativeEvent: { pointerType: 'mouse' },
      });
    });
    expect(preventRoot).toHaveBeenCalledTimes(1);
    const rootPopout = renderer!.root.find(
      (node) => typeof node.type === 'string' && 'data-popout' in node.props
    );
    expect(menuEntryLabels(rootPopout)).toEqual(['New Room', 'Add Existing Room']);
  });

  it('keeps Home room routes and shows inheritance only in sub-space sections', () => {
    const { space, joined, design, designReview } = rooms.ids;
    const store = createStore();
    seedSidebarFolds(store, '@alice:example.org');
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [space, joined, design, designReview] });
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map([
        [joined, new Set([space])],
        [design, new Set([space])],
        [designReview, new Set([design])],
      ]),
    });
    const closedAtom = makeClosedNavCategoriesAtom('@alice:example.org');
    const makeSection = (
      spaceId: string,
      roomId: string,
      parentSpaceId?: string
    ): RenderedSpaceRoomSection => ({
      spaceId,
      isRoot: false,
      parentSpaceId,
      ancestorSpaceIds: parentSpaceId ? [parentSpaceId] : [],
      isEmpty: false,
      categoryId: makeNavCategoryId('home', 'space', spaceId),
      ownRoomsByName: [roomId],
      scopeRoomsByName: [roomId],
      closed: false,
      tree: { top: [roomId], children: new Map() },
      orderedTop: [roomId],
      shownRoomIds: [roomId],
      visibleRoomIds: [roomId],
      listedRoomIds: [roomId],
      mode: 'name',
      showTimes: false,
      inheritFrom: parentSpaceId ? [parentSpaceId] : undefined,
      sort: {
        mode: 'name',
        inherit: parentSpaceId ? { mode: 'name', overridden: false, onReset: vi.fn() } : undefined,
        hasSavedOrder: false,
        onModeChange: vi.fn(),
      },
    });

    const topSection = makeSection(space, joined);
    const subSection = makeSection(design, designReview, space);

    act(() => {
      renderer = create(
        <Provider store={store}>
          <ClosedNavCategoriesProvider value={closedAtom}>
            <SpaceRoomSection
              section={topSection}
              spaceId={space}
              spaceIdOrAlias={space}
              selectedRoomId={undefined}
              closedCategories={new Set()}
              onCategoryClick={vi.fn()}
              onReorder={vi.fn()}
              roomPath={getHomeRoomPath}
            />
            <SpaceRoomSection
              section={subSection}
              spaceId={design}
              spaceIdOrAlias={design}
              selectedRoomId={undefined}
              closedCategories={new Set()}
              onCategoryClick={vi.fn()}
              onReorder={vi.fn()}
              roomPath={getHomeRoomPath}
            />
          </ClosedNavCategoriesProvider>
        </Provider>
      );
    });

    // Rows link to /home/<room>, omit spaceId (so actions stay in Home), and keep removeFromSpaceId.
    expect(
      rows().map((node) => ({
        room: node.props['data-row-room'],
        link: node.props['data-link'],
        spaceId: node.props['data-space'],
        removeFromSpaceId: node.props['data-remove-from-space'],
      }))
    ).toEqual([
      { room: joined, link: getHomeRoomPath(joined), spaceId: undefined, removeFromSpaceId: space },
      {
        room: designReview,
        link: getHomeRoomPath(designReview),
        spaceId: undefined,
        removeFromSpaceId: design,
      },
    ]);
    expect(subRooms.previewPath?.(designReview)).toBe(getHomeRoomPath(designReview));

    const rect = { x: 0, y: 0, width: 24, height: 24 };

    // Top-level Home space section: shows Space overview and Pin to Sidebar, but omits Match space.
    const topOptions = renderer!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'garden options'
    );
    act(() => {
      topOptions.props.onClick({
        currentTarget: { getBoundingClientRect: () => rect },
        nativeEvent: { pointerType: 'mouse' },
      });
    });
    const topPopout = renderer!.root.find(
      (node) => typeof node.type === 'string' && 'data-popout' in node.props
    );
    const topRadios = sortChoices(topPopout)
      .findAll((node) => node.props.role === 'menuitemradio')
      .map((node) => textOf(node));
    const topEntries = menuEntryLabels(topPopout);
    expect(topRadios.some((label) => label.includes('Match space'))).toBe(false);
    expect(topEntries).toContain('Space overview');
    expect(topEntries).toContain('Pin to Sidebar');
    expect(topEntries).not.toContain('Unpin from Sidebar');

    // Sub-space Home section: shows Space overview, Match space, and Pin to Sidebar.
    const subOptions = renderer!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Design Team options'
    );
    act(() => {
      subOptions.props.onClick({
        currentTarget: { getBoundingClientRect: () => rect },
        nativeEvent: { pointerType: 'mouse' },
      });
    });
    const subPopout = renderer!.root.findAll(
      (node) => typeof node.type === 'string' && 'data-popout' in node.props
    )[1]!;
    const subRadios = sortChoices(subPopout)
      .findAll((node) => node.props.role === 'menuitemradio')
      .map((node) => textOf(node));
    const subEntries = menuEntryLabels(subPopout);
    expect(subRadios.some((label) => label.includes('Match space'))).toBe(true);
    expect(subEntries).toContain('Space overview');
    expect(subEntries).toContain('Pin to Sidebar');
  });

  it('renders quiet unread and highlight dots on collapsed Home SpaceRoomSection with subtree roll-up', () => {
    const { space, joined, design, designReview } = rooms.ids;
    const store = createStore();
    seedSidebarFolds(store, '@alice:example.org');
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [space, joined, design, designReview] });
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
    store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents: new Map() });
    store.set(roomToUnreadAtom, {
      type: 'RESET',
      unreadInfos: [{ roomId: designReview, total: 1, highlight: 0 }],
    });
    const closedAtom = makeClosedNavCategoriesAtom('@alice:example.org');
    const collapsedTop: RenderedSpaceRoomSection = {
      spaceId: space,
      isRoot: false,
      parentSpaceId: undefined,
      ancestorSpaceIds: [],
      isEmpty: false,
      categoryId: makeNavCategoryId('home', 'space', space),
      ownRoomsByName: [joined],
      scopeRoomsByName: [joined],
      closed: true,
      tree: { top: [joined], children: new Map() },
      orderedTop: [joined],
      shownRoomIds: [joined],
      listedRoomIds: [],
      visibleRoomIds: [],
      mode: 'name',
      showTimes: false,
      inheritFrom: undefined,
    };

    act(() => {
      renderer = create(
        <Provider store={store}>
          <ClosedNavCategoriesProvider value={closedAtom}>
            <SpaceRoomSection
              section={collapsedTop}
              subtreeShownRoomIds={[joined, designReview]}
              spaceId={space}
              spaceIdOrAlias={space}
              selectedRoomId={undefined}
              closedCategories={new Set()}
              onCategoryClick={vi.fn()}
              onReorder={vi.fn()}
              roomPath={getHomeRoomPath}
              quietUnread
            />
          </ClosedNavCategoriesProvider>
        </Provider>
      );
    });

    // Plain unread rolled up from nested sub-space: data-unread present, no data-highlight.
    const plainDot = unreadDots(spaceNameButton(rooms.of(space).name));
    expect(plainDot).toHaveLength(1);
    expect(plainDot[0]!.props['data-highlight']).toBeUndefined();

    // Upgrading to a mention sets data-highlight="true".
    act(() =>
      store.set(roomToUnreadAtom, {
        type: 'RESET',
        unreadInfos: [{ roomId: designReview, total: 2, highlight: 1 }],
      })
    );
    const highlightDot = unreadDots(spaceNameButton(rooms.of(space).name));
    expect(highlightDot).toHaveLength(1);
    expect(highlightDot[0]!.props['data-highlight']).toBe('true');
  });
});
