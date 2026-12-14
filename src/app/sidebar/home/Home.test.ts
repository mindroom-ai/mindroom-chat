// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { Provider, createStore } from 'jotai';
import { RelationType, RoomEvent, RoomStateEvent } from 'matrix-js-sdk';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import type { RoomToParents } from '../../matrix/types/room';
import { createSpaceModalAtom } from '../../navigation/createSpaceModal';
import { UnreadBadge } from '../../ui/UnreadBadge';
import * as navReveal from '../../ui/nav/useRevealCurrentNavLink';
import {
  type ClosedNavCategoriesAtom,
  makeClosedNavCategoriesAtom,
} from '../../ui/nav/closedNavCategories';
import * as searchFieldCss from '../../ui/SearchField.css';
import { LoneTouchTarget, PairedTouchTarget } from '../../ui/styles/TouchTarget.css';
import { ListHeaderAction } from '../ListNavigation.css';
import * as homeSectionsCss from './HomeSections.css';
import { seedSidebarFolds } from '../../../test/utils/sidebarFolds';
import { Home } from './Home';

const {
  navigate,
  screen,
  sortState,
  roomsById,
  groupProps,
  sectionDropIds,
  closedState,
  homeState,
  shortcutCalls,
  focusTrapState,
} = vi.hoisted(() => {
  const sort: {
    mode: 'recent' | 'name' | 'manual';
    showTimes: boolean;
    savedList: string[] | undefined;
    setMode: ReturnType<typeof vi.fn>;
    setShowTimes: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
  } = {
    mode: 'name',
    showTimes: false,
    savedList: undefined,
    setMode: vi.fn(),
    setShowTimes: vi.fn(),
    save: vi.fn(),
  };
  return {
    navigate: vi.fn(),
    screen: { size: 'Desktop' },
    sortState: sort,
    groupProps: [] as Array<{ canMoveRoom?: unknown; onMoveRoom?: unknown }>,
    sectionDropIds: [] as string[],
    closedState: { atom: undefined as ClosedNavCategoriesAtom | undefined },
    homeState: {
      userId: '@alice:example.org',
      directRooms: [] as Array<{ roomId: string }>,
      homeAgents: [] as Array<Record<string, unknown>>,
      directTabShown: true,
      createSpaceOffered: true,
      selectedRoomId: undefined as string | undefined,
      routeKey: 'home',
    },
    shortcutCalls: [] as Array<readonly string[]>,
    focusTrapState: {
      options: undefined as
        | {
            escapeDeactivates?: (event: KeyboardEvent) => boolean;
            onDeactivate?: () => void;
          }
        | undefined,
    },
    roomsById: new Map<
      string,
      { roomId: string; name: string; lastActive: number; space?: boolean }
    >([
      ['!room:example.org', { roomId: '!room:example.org', name: 'Alpha', lastActive: 1000 }],
      ['!beta:example.org', { roomId: '!beta:example.org', name: 'Beta', lastActive: 3000 }],
      [
        '!work:example.org',
        { roomId: '!work:example.org', name: 'Work', lastActive: 0, space: true },
      ],
      [
        '!design:example.org',
        { roomId: '!design:example.org', name: 'Design Team', lastActive: 0, space: true },
      ],
      [
        '!planning:example.org',
        { roomId: '!planning:example.org', name: 'Weekly Planning', lastActive: 2000 },
      ],
      [
        '!sketches:example.org',
        { roomId: '!sketches:example.org', name: 'Sketches', lastActive: 1500 },
      ],
      [
        '!garden:example.org',
        { roomId: '!garden:example.org', name: 'Garden Club', lastActive: 0, space: true },
      ],
      [
        '!plants:example.org',
        { roomId: '!plants:example.org', name: 'Plant Care', lastActive: 1200 },
      ],
    ]),
  };
});

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigate,
  useLocation: () => ({ key: homeState.routeKey }),
}));

vi.mock('folds', async () => {
  const reactModule = await import('react');
  const passthrough = ({ children }: { children?: React.ReactNode }) =>
    reactModule.createElement('div', null, children);
  const button = ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    reactModule.createElement('button', props, children);

  return {
    Avatar: passthrough,
    Badge: passthrough,
    Box: passthrough,
    Button: button,
    Icon: passthrough,
    IconButton: button,
    Input: ({
      before,
      after,
      inputSize,
      variant: _variant,
      size: _size,
      radii: _radii,
      outlined: _outlined,
      ...props
    }: React.ComponentProps<typeof import('folds').Input>) =>
      reactModule.createElement(
        'div',
        null,
        before,
        reactModule.createElement('input', { ...props, size: inputSize }),
        after
      ),
    DefaultReset: 'reset',
    color: {
      Critical: { Main: '#f00' },
      Other: { Shadow: '#0002' },
      Primary: { Main: '#00f' },
      Success: { Main: '#0f0' },
      Background: { Container: '#fff' },
      Surface: { Container: '#fff', OnContainer: '#000' },
      SurfaceVariant: { Container: '#eee', OnContainer: '#111' },
    },
    Icons: {
      Category: 'Category',
      Check: 'Check',
      ChevronBottom: 'ChevronBottom',
      ChevronTop: 'ChevronTop',
      Cross: 'Cross',
      Filter: 'Filter',
      Hash: 'Hash',
      Link: 'Link',
      Message: 'Message',
      Plus: 'Plus',
      Search: 'Search',
      Sort: 'Sort',
      SpacePlus: 'SpacePlus',
      VerticalDots: 'VerticalDots',
    },
    Spinner: () => reactModule.createElement('span', { 'data-spinner': 'true' }),
    Menu: ({ children, ref }: { children?: React.ReactNode; ref?: React.Ref<HTMLDivElement> }) =>
      reactModule.createElement('div', { ref }, children),
    PopOut: ({ anchor, content }: { anchor?: unknown; content: React.ReactNode }) =>
      anchor ? reactModule.createElement('div', null, content) : null,
    Switch: ({ value }: { value?: boolean }) =>
      reactModule.createElement('span', { 'data-switch': String(Boolean(value)) }),
    Text: passthrough,
    config: {
      fontSize: { T200: '0.8125rem' },
      space: { S100: '4px', S200: '8px' },
      opacity: { Disabled: 0.4, P300: 0.3, P500: 0.5 },
      radii: { Pill: '999px' },
      borderWidth: { B300: '1px', B400: '2px' },
      fontWeight: { W400: 400 },
    },
    toRem: () => '10rem',
  };
});

vi.mock('@tanstack/react-virtual', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-virtual')>()),
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 36,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 36 })),
    measureElement: vi.fn(),
    scrollOffset: 0,
    takeSnapshot: () => [],
  }),
}));

vi.mock('../../ui/glass/GlassPrimitives', async () => {
  const reactModule = await import('react');
  return {
    Line: () => reactModule.createElement('hr'),
    Menu: ({ children, ...props }: { children?: React.ReactNode }) =>
      reactModule.createElement('div', { role: 'menu', ...props }, children),
    MenuItem: ({
      as: As = 'button',
      children,
      after,
      ...props
    }: {
      as?: 'button' | 'div';
      children?: React.ReactNode;
      after?: React.ReactNode;
      [key: string]: unknown;
    }) => reactModule.createElement(As, props, children, after),
  };
});

vi.mock('../../matrix/state/archivedRooms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/state/archivedRooms')>()),
  useVisibleRooms: (rooms: string[]) => rooms,
}));

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({
    children,
    focusTrapOptions,
  }: {
    children: React.ReactNode;
    focusTrapOptions?: typeof focusTrapState.options;
  }) => {
    focusTrapState.options = focusTrapOptions;
    return React.createElement(React.Fragment, null, children);
  },
}));

vi.mock('../../ui/nav/NavItem', async () => {
  const reactModule = await import('react');
  const passthrough = ({
    children,
    ...props
  }: {
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => reactModule.createElement('div', props, children);
  return {
    NavButton: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
      reactModule.createElement('button', props, children),
    NavCategory: passthrough,
    NavEmptyCenter: passthrough,
    NavEmptyLayout: ({ options }: { options?: React.ReactNode }) =>
      reactModule.createElement('div', { 'data-empty-layout': 'true' }, options),
    NavItem: passthrough,
    NavItemContent: passthrough,
    NavLink: ({
      children,
      to,
      ...props
    }: {
      children?: React.ReactNode;
      to?: string;
      [key: string]: unknown;
    }) => reactModule.createElement('a', { href: to, ...props }, children),
  };
});
vi.mock('../../ui/nav/NavCategoryHeader', async () => {
  const reactModule = await import('react');
  const passthrough = ({ children }: { children?: React.ReactNode }) =>
    reactModule.createElement('div', null, children);
  return {
    NavCategoryHeader: passthrough,
  };
});

vi.mock('../../routes/pathUtils', () => ({
  getDirectCreatePath: () => '/direct/create',
  getExplorePath: () => '/explore',
  getHomeCreatePath: () => '/home/create',
  getHomeRoomPath: (roomId: string) => `/home/${roomId}`,
  getHomeSearchPath: () => '/home/search',
  withSearchParam: (path: string) => path,
}));

vi.mock('../../navigation/useSelectedRoom', () => ({
  useSelectedRoom: () => homeState.selectedRoomId,
}));
vi.mock('../../routes/useHomeSelected', () => ({
  useHomeCreateSelected: () => false,
}));
vi.mock('../../lib/hooks/useScreenSize', () => ({
  ScreenSize: { Desktop: 'Desktop', Tablet: 'Tablet', Mobile: 'Mobile' },
  useScreenSizeContext: () => screen.size,
}));
vi.mock('../../command-palette/CommandPaletteSearchField', () => ({
  CommandPaletteSearchField: ({ className }: { className?: string }) =>
    React.createElement('button', { className, 'data-find-anything': true }, 'Find anything'),
}));
vi.mock('../../ui/SearchField.css', () => ({ NavSearchField: 'nav', SearchField: 'search' }));
const mockClient = vi.hoisted(() => ({
  instance: null as EventEmitter | null,
}));

const getMockClient = (): EventEmitter => {
  if (!mockClient.instance) {
    mockClient.instance = Object.assign(new EventEmitter(), {
      getRoom: (roomId: string) => {
        const info = roomsById.get(roomId);
        if (!info) return null;
        return {
          roomId: info.roomId,
          name: info.name,
          isSpaceRoom: () => Boolean(info.space),
          getMyMembership: () => 'join',
          getLastActiveTimestamp: () => info.lastActive,
          currentState: { getStateEvents: () => [] },
          getLiveTimeline: () => ({
            getState: () => ({
              getStateEvents: (type: string) => {
                if (!info.space) return undefined;
                if (type === 'm.room.create')
                  return {
                    getContent: () => ({ type: 'm.space' }),
                    getTs: () => 1,
                    getSender: () => homeState.userId,
                  };
                if (type === 'm.room.power_levels') {
                  return { getContent: () => ({ users: { [homeState.userId]: 100 } }) };
                }
                return undefined;
              },
            }),
          }),
          on: vi.fn(),
          off: vi.fn(),
          removeListener: vi.fn(),
        };
      },
      getSafeUserId: () => homeState.userId,
      getAccountData: () => undefined,
    });
  }
  return mockClient.instance;
};

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => getMockClient(),
}));
vi.mock('../../ui/VirtualTile', () => ({
  VirtualTile: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
vi.mock('../room-nav/RoomNavCategoryButton', () => ({
  RoomNavCategoryButton: ({
    children,
    after,
    closed,
    ...props
  }: {
    children?: React.ReactNode;
    after?: React.ReactNode;
    closed?: boolean;
    [key: string]: unknown;
  }) => React.createElement('button', { 'aria-expanded': !closed, ...props }, children, after),
}));
vi.mock('../room-nav/RoomNavItem', () => ({
  RoomNavItem: ({
    room,
    linkPath,
    direct,
    nameOverride,
    selected,
    removeFromSpaceId,
    activityTimestamp,
    subRoom,
  }: {
    room: { roomId: string };
    linkPath: string;
    direct?: boolean;
    nameOverride?: string;
    selected?: boolean;
    removeFromSpaceId?: string;
    activityTimestamp?: number;
    subRoom?: boolean;
  }) =>
    React.createElement('div', {
      'data-room-nav-item': room.roomId,
      'data-link-path': linkPath,
      'data-direct': direct ? 'true' : undefined,
      'data-name-override': nameOverride,
      'data-remove-from-space': removeFromSpaceId,
      'data-activity-ts': activityTimestamp,
      'data-subroom': subRoom,
      'data-selected': selected ? 'true' : undefined,
    }),
}));
vi.mock('../room-nav/roomOrder', () => ({
  HOME_ROOM_LIST: 'home',
  useRoomOrders: () => ({
    orderOf: (_listId: string, roomIds: readonly string[]) =>
      sortState.savedList ? [...sortState.savedList] : [...roomIds],
    modeOf: () => sortState.mode,
    hasExplicitMode: () => sortState.mode !== 'name',
    showTimes: sortState.showTimes,
    hasSavedOrder: () => Boolean(sortState.savedList?.length),
    save: sortState.save,
    setMode: sortState.setMode,
    setShowTimes: sortState.setShowTimes,
    resetSubspaceOverride: vi.fn(),
    appendRoom: vi.fn(),
  }),
}));
vi.mock('../room-nav/SortableRoomList', () => ({
  SortableRoomGroup: ({
    children,
    canMoveRoom,
    onMoveRoom,
  }: {
    children?: React.ReactNode;
    canMoveRoom?: unknown;
    onMoveRoom?: unknown;
  }) => {
    groupProps.push({ canMoveRoom, onMoveRoom });
    return React.createElement('div', { 'data-sortable-group': 'true' }, children);
  },
  useRoomSectionDrop: (spaceId: string) => {
    sectionDropIds.push(spaceId);
    return { className: 'section-drop-class', 'data-section-drop': spaceId };
  },
  SortableRoomList: ({
    children,
    reorderDisabled,
  }: {
    children?: React.ReactNode;
    reorderDisabled?: boolean;
  }) =>
    React.createElement(
      'div',
      { 'data-sortable-list': 'home', 'data-reorder-disabled': String(Boolean(reorderDisabled)) },
      children
    ),
  SortableRoomRow: ({
    room,
    activityTimestamp,
  }: {
    room: { roomId: string };
    activityTimestamp?: number;
  }) =>
    React.createElement('div', {
      'data-home-room-row': room.roomId,
      'data-activity-ts': activityTimestamp ?? '',
    }),
}));
vi.mock('../space/SpaceRoomSection', () => {
  type MockSection = {
    spaceId: string;
    categoryId: string;
    closed: boolean;
    listedRoomIds: string[];
    shownRoomIds: string[];
    ancestorSpaceIds: string[];
  };
  type MockChildNode = {
    section: MockSection;
    children: MockChildNode[];
    subtreeShownRoomIds: string[];
  };
  const MockSpaceRoomSection = ({
    section,
    childNodes = [],
    subtreeShownRoomIds,
    roomPath,
    showOverview,
    quietUnread,
    pinMode,
  }: {
    section: MockSection;
    childNodes?: MockChildNode[];
    subtreeShownRoomIds?: string[];
    roomPath?: (roomId: string) => string;
    showOverview?: boolean;
    quietUnread?: boolean;
    pinMode?: string | ((target: MockSection) => string | undefined);
  }): React.ReactElement => {
    const resolvedPin = typeof pinMode === 'function' ? pinMode(section) : pinMode;
    return React.createElement(
      'div',
      {
        'data-space-section': section.spaceId,
        'data-category-id': section.categoryId,
        'data-closed': String(section.closed),
        'data-listed-rooms': section.listedRoomIds.join(','),
        'data-subtree-rooms': (subtreeShownRoomIds ?? section.shownRoomIds).join(','),
        'data-room-path': roomPath?.('!sample') ?? '',
        'data-show-overview': String(Boolean(showOverview)),
        'data-quiet-unread': String(Boolean(quietUnread)),
        'data-pin-mode': resolvedPin ?? '',
      },
      React.createElement('button', { 'data-category-id': section.categoryId }),
      !section.closed
        ? childNodes.map((child) =>
            React.createElement(MockSpaceRoomSection, {
              key: child.section.categoryId,
              section: child.section,
              childNodes: child.children,
              subtreeShownRoomIds: child.subtreeShownRoomIds,
              roomPath,
              showOverview,
              quietUnread,
              pinMode,
            })
          )
        : null
    );
  };
  return { SpaceRoomSection: MockSpaceRoomSection };
});
vi.mock('../../ui/nav/useCategoryHandler', async (importOriginal) =>
  importOriginal<typeof import('../../ui/nav/useCategoryHandler')>()
);
vi.mock('../../routes/useNavToActivePathMapper', () => ({
  useNavToActivePathMapper: vi.fn(),
}));
vi.mock('../../ui/page/Page', async () => {
  const reactModule = await import('react');
  const passthrough = ({ children }: { children?: React.ReactNode }) =>
    reactModule.createElement('div', null, children);
  const pageNavContent = ({
    header,
    children,
    scrollRef,
  }: {
    header?: React.ReactNode;
    children?: React.ReactNode;
    scrollRef?: React.Ref<HTMLDivElement>;
  }) =>
    reactModule.createElement(
      'div',
      { ref: scrollRef, 'data-page-nav-content': true },
      header,
      children
    );
  return { PageNav: passthrough, PageNavContent: pageNavContent, PageNavHeader: passthrough };
});
vi.mock('../../ui/nav/useClosedNavCategories', () => ({
  useClosedNavCategoriesAtom: () => closedState.atom!,
}));
vi.mock('../../lib/keyboard', () => ({ stopPropagation: vi.fn(() => true) }));
vi.mock('../../matrix/hooks/useRoomsNotificationPreferences', () => ({
  getRoomNotificationMode: vi.fn(),
  useRoomsNotificationPreferencesContext: () => new Map(),
}));
vi.mock('../../rooms/join/JoinAddressPrompt', async () => {
  const reactModule = await import('react');
  return {
    JoinAddressPrompt: ({
      onOpen,
      returnFocusTo,
    }: {
      onOpen: (roomIdOrAlias: string, viaServers?: string[], eventId?: string) => void;
      returnFocusTo?: HTMLElement | null;
    }) =>
      reactModule.createElement('div', {
        'data-join-address-prompt': 'true',
        onOpen,
        returnFocusTo,
      }),
  };
});
vi.mock('../threads/LiveThreadsDock', () => ({
  LiveThreadsDock: () => React.createElement('div', { 'data-live-dock': true }),
}));
vi.mock('../../notifications/MarkRoomsReadMenuItem', () => ({
  MarkRoomsReadMenuItem: ({ roomIds }: { roomIds: string[] }) =>
    React.createElement('div', { 'data-mark-read-rooms': roomIds.join(',') }),
}));
vi.mock('./HiddenRailPages', () => ({ HiddenRailPages: () => null }));
vi.mock('../direct/useDirectRooms', () => ({
  useDirectRooms: () => homeState.directRooms,
  useDirectRoomIds: () => homeState.directRooms.map((room) => room.roomId),
}));
vi.mock('./homeAgents', () => ({
  useHomeAgents: () => homeState.homeAgents,
  startDirectChat: vi.fn(),
  agentNameIn: (_room: unknown, userId: string) => userId.replace(/^@mindroom_/, '').split(':')[0],
}));
vi.mock('../../settings/railButtons', () => ({
  useRailButtons: () => ({ direct: homeState.directTabShown, createSpace: false }),
  useOfferedRailButtons: () => ({ createSpace: homeState.createSpaceOffered }),
}));
vi.mock('../useRoomListShortcuts', () => ({
  useRoomListShortcuts: (roomIds: readonly string[]) => {
    shortcutCalls.push([...roomIds]);
  },
}));
vi.mock('../../avatars/UserAvatar', () => ({
  UserAvatar: ({ alt }: { alt?: string }) => React.createElement('span', null, alt),
}));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));
vi.mock('../../matrix/hooks/useCapabilities', () => ({
  useCapabilities: () => ({ 'm.room_versions': { default: '11' } }),
}));
vi.mock('../../matrix/hooks/useRoomActiveRuns', () => ({
  useRoomActiveRuns: () => ({ runs: [], threads: new Set() }),
}));
vi.mock('../../matrix/matrix', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/matrix')>()),
  getCanonicalAliasOrRoomId: (_mx: unknown, roomId: string) => roomId,
  mxcUrlToHttp: () => undefined,
}));
vi.mock('./MacAppMenuEntry', () => ({ MacAppMenuEntry: () => null }));

const makeStore = (
  rooms: string[],
  parents: Record<string, string[]> = {},
  chatRooms: string[] = []
) => {
  const store = createStore();
  seedSidebarFolds(store, homeState.userId);
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms });
  store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
  const roomToParents: RoomToParents = new Map(
    Object.entries(parents).map(([id, list]) => [id, new Set(list)])
  );
  store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents, chatRooms });
  return store;
};

const renderHome = (
  rooms: string[],
  parents: Record<string, string[]> = {},
  existingStore?: ReturnType<typeof createStore>
) => {
  closedState.atom = makeClosedNavCategoriesAtom(homeState.userId);
  const store = existingStore ?? makeStore(rooms, parents);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(React.createElement(Provider, { store }, React.createElement(Home)), {
      createNodeMock: (element) =>
        (element.props as { 'data-page-nav-content'?: boolean })['data-page-nav-content']
          ? document.createElement('div')
          : null,
    });
  });
  return { renderer, store };
};

const makeDm = (roomId: string, partnerId: string, joined = 2, lastActive = 1000) => ({
  roomId,
  name: roomId,
  myUserId: '@alice:example.org',
  getJoinedMemberCount: () => joined,
  getInvitedMemberCount: () => 0,
  getLastActiveTimestamp: () => lastActive,
  getAvatarFallbackMember: () => ({ userId: partnerId, getMxcAvatarUrl: () => null }),
  getMembers: () => [
    { userId: '@alice:example.org', membership: 'join' },
    { userId: partnerId, membership: 'join' },
  ],
});

const fakeAnchorEvent = {
  currentTarget: {
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 120, height: 32 }),
    focus: vi.fn(),
  },
};

const homeActions = (renderer: ReactTestRenderer, action: string) =>
  renderer.root.findAll(
    (node) => node.type === 'button' && node.props['data-home-room-action'] === action
  );

const expectCreateSpaceStaysInHome = (
  button: ReactTestInstance,
  store: ReturnType<typeof createStore>,
  extraOptions = {}
) => {
  act(() => {
    button.props.onClick();
  });
  expect(store.get(createSpaceModalAtom)).toEqual({ navigateOnCreate: false, ...extraOptions });
  act(() => store.set(createSpaceModalAtom, undefined));
};

const expectEmptyRoomActionsWork = (renderer: ReactTestRenderer) => {
  const createButton = renderer.root.find(
    (node) => node.type === 'button' && node.props['data-home-room-action'] === 'create'
  );
  const joinButton = renderer.root.find(
    (node) => node.type === 'button' && node.props['data-home-room-action'] === 'join'
  );

  act(() => {
    createButton.props.onClick();
  });
  expect(navigate).toHaveBeenCalledWith('/home/create');
  navigate.mockReset();

  act(() => {
    joinButton.props.onClick();
  });
  const joinPrompt = renderer.root.find(
    (node) => node.type === 'div' && node.props['data-join-address-prompt'] === 'true'
  );
  act(() => {
    joinPrompt.props.onOpen('!joined:example.org');
  });
  expect(navigate).toHaveBeenCalledWith('/home/!joined:example.org');
};

const openHomeOptions = (renderer: ReactTestRenderer) => {
  const trigger = renderer.root.find(
    (node) => node.type === 'button' && node.props['aria-label'] === 'Home Options'
  );
  act(() => {
    trigger.props.onClick(fakeAnchorEvent);
  });
  return renderer.root.findByProps({ role: 'menu', 'aria-label': 'Home Options' });
};

const expectPopulatedAddRoomsMenuWorks = (renderer: ReactTestRenderer) => {
  // Populated Home hides direct top Create/Join buttons until + Add rooms menu opens.
  expect(
    renderer.root.findAll(
      (node) => node.type === 'button' && node.props['data-home-room-action'] === 'create'
    )
  ).toHaveLength(0);
  expect(
    renderer.root.findAll(
      (node) => node.type === 'button' && node.props['data-home-room-action'] === 'join'
    )
  ).toHaveLength(0);

  const openMenu = () => {
    const addButton = renderer.root.find(
      (node) => node.type === 'button' && node.props['data-home-room-action'] === 'add'
    );
    act(() => {
      addButton.props.onClick(fakeAnchorEvent);
    });
  };

  const openMenus = () => renderer.root.findAll((node) => node.props.role === 'menu');

  openMenu();
  const createItem = renderer.root.find(
    (node) => node.type === 'button' && node.props['data-home-room-action'] === 'create'
  );
  act(() => {
    createItem.props.onClick();
  });
  expect(openMenus()).toHaveLength(0);
  expect(navigate).toHaveBeenCalledWith('/home/create');
  navigate.mockReset();

  openMenu();
  const joinItem = renderer.root.find(
    (node) => node.type === 'button' && node.props['data-home-room-action'] === 'join'
  );
  act(() => {
    joinItem.props.onClick();
  });
  expect(openMenus()).toHaveLength(0);
  const joinPrompt = renderer.root.find(
    (node) => node.type === 'div' && node.props['data-join-address-prompt'] === 'true'
  );
  expect(joinPrompt.props.returnFocusTo).toBe(fakeAnchorEvent.currentTarget);
  act(() => {
    joinPrompt.props.onOpen('!joined:example.org');
  });
  expect(navigate).toHaveBeenCalledWith('/home/!joined:example.org');

  // Escape closes the menu and restores focus to its opener; outside click closes without refocusing.
  fakeAnchorEvent.currentTarget.focus.mockReset();
  openMenu();
  expect(focusTrapState.options?.escapeDeactivates?.({} as KeyboardEvent)).toBe(true);
  act(() => focusTrapState.options?.onDeactivate?.());
  expect(openMenus()).toHaveLength(0);
  expect(fakeAnchorEvent.currentTarget.focus).toHaveBeenCalledTimes(1);

  fakeAnchorEvent.currentTarget.focus.mockReset();
  openMenu();
  act(() => focusTrapState.options?.onDeactivate?.());
  expect(openMenus()).toHaveLength(0);
  expect(fakeAnchorEvent.currentTarget.focus).not.toHaveBeenCalled();
};

describe('Home', () => {
  afterEach(() => {
    screen.size = 'Desktop';
    sortState.mode = 'name';
    sortState.showTimes = false;
    sortState.savedList = undefined;
    sortState.setMode.mockReset();
    sortState.setShowTimes.mockReset();
    navigate.mockReset();
    groupProps.length = 0;
    sectionDropIds.length = 0;
    homeState.userId = '@alice:example.org';
    homeState.directRooms = [];
    homeState.homeAgents = [];
    homeState.directTabShown = true;
    homeState.createSpaceOffered = true;
    homeState.selectedRoomId = undefined;
    homeState.routeKey = 'home';
    vi.unstubAllGlobals();
    if (typeof localStorage !== 'undefined' && typeof localStorage.clear === 'function') {
      localStorage.clear();
    }
    focusTrapState.options = undefined;
    fakeAnchorEvent.currentTarget.focus.mockReset();
    shortcutCalls.length = 0;
  });

  const textOf = (node: ReactTestInstance | string): string =>
    typeof node === 'string' ? node : node.children.map((child) => textOf(child)).join(' ');

  const isSortRoomsTrigger = (node: ReactTestInstance) =>
    node.type === 'button' && textOf(node).startsWith('Sort rooms');

  const activitySwitch = (node: ReactTestInstance) =>
    node.type === 'div' &&
    node.props.role === 'menuitemcheckbox' &&
    textOf(node).includes('Show activity times');

  const outsideOptions = { 'aria-label': 'Outside spaces options' };

  const selectTab = (renderer: ReactTestRenderer, id: string) => {
    const tab = renderer.root.findByProps({ role: 'tab', 'data-home-tab': id });
    act(() => {
      tab.props.onClick();
    });
  };

  const findFields = (renderer: ReactTestRenderer) =>
    renderer.root.findAllByProps({ 'data-find-anything': true });

  const findAllThreadsLinks = (renderer: ReactTestRenderer) =>
    renderer.root.findAll((node) => node.type === 'a' && textOf(node).trim() === 'All threads');

  it('browses independent full people lists and reveals a previously filtered DM on navigation', () => {
    homeState.directRooms = Array.from({ length: 9 }, (_, index) =>
      makeDm(`!person-${index}:example.org`, `@person-${index}:example.org`)
    );
    const { renderer, store } = renderHome(['!room:example.org']);
    const tab = (id: string) => renderer.root.findByProps({ role: 'tab', 'data-home-tab': id });
    const field = () => renderer.root.findByType('input');
    const type = (value: string) => {
      act(() => {
        field().props.onChange({ currentTarget: { value } });
      });
    };
    const show = (id: string) => {
      act(() => {
        tab(id).props.onClick();
      });
    };

    expect(tab('rooms').props['aria-selected']).toBe(true);
    expect(shortcutCalls.at(-1)).toEqual(['!room:example.org']);
    show('dms');
    expect(shortcutCalls.at(-1)).toHaveLength(9);
    type('person-8');
    expect(shortcutCalls.at(-1)).toEqual(['!person-8:example.org']);
    show('agents');
    type('nothing');
    show('dms');
    expect(field().props.value).toBe('person-8');
    homeState.selectedRoomId = '!person-0:example.org';
    act(() => renderer.update(React.createElement(Provider, { store }, React.createElement(Home))));
    expect(field().props.value).toBe('');
    expect(shortcutCalls.at(-1)).toContain('!person-0:example.org');
    show('agents');
    expect(field().props.value).toBe('nothing');
    act(() => renderer.unmount());
  });

  it('keeps browsing until a selected agent DM arrives, then reveals it', () => {
    const dm = makeDm('!planner:example.org', '@mindroom_planner:example.org');
    const reveal = vi.spyOn(navReveal, 'useRevealCurrentNavLink');
    const { renderer, store } = renderHome(['!room:example.org']);
    onTestFinished(() => {
      act(() => renderer.unmount());
      reveal.mockRestore();
    });
    const tab = (id: string) => renderer.root.findByProps({ role: 'tab', 'data-home-tab': id });
    const field = () => renderer.root.findByType('input');
    const type = (value: string) => {
      act(() => {
        field().props.onChange({ currentTarget: { value } });
      });
    };
    selectTab(renderer, 'agents');
    type('drafts');
    selectTab(renderer, 'dms');
    type('planning');
    act(() => store.set(mDirectAtom, { type: 'UPDATE', rooms: new Set([dm.roomId]) }));

    homeState.routeKey = 'agent-dm';
    homeState.selectedRoomId = dm.roomId;
    act(() => renderer.update(React.createElement(Provider, { store }, React.createElement(Home))));
    expect(tab('dms').props['aria-selected']).toBe(true);
    expect(field().props.value).toBe('planning');
    type('updated');

    act(() => {
      homeState.directRooms = [dm];
      store.set(allRoomsAtom, { type: 'PUT', roomId: dm.roomId });
    });
    expect(tab('agents').props['aria-selected']).toBe(true);
    expect(field().props.value).toBe('');
    expect(reveal).toHaveBeenCalledWith(expect.any(HTMLElement), dm.roomId);
    selectTab(renderer, 'dms');
    expect(field().props.value).toBe('updated');
  });

  it('badges only hidden unread conversations on active People tabs', () => {
    const maya = makeDm('!maya:example.org', '@maya:example.org');
    const liam = makeDm('!liam:example.org', '@liam:example.org');
    const planner = makeDm('!planner:example.org', '@mindroom_planner:example.org');
    const writer = makeDm('!writer:example.org', '@mindroom_writer:example.org');
    homeState.directRooms = [maya, liam, planner, writer];
    const { renderer, store } = renderHome([]);
    onTestFinished(() => {
      act(() => renderer.unmount());
    });
    const tab = (id: string) => renderer.root.findByProps({ role: 'tab', 'data-home-tab': id });
    const highlights = (id: string) =>
      tab(id)
        .findAllByType(UnreadBadge)
        .map((badge) => badge.props.highlight);
    act(() => {
      store.set(roomToUnreadAtom, {
        type: 'RESET',
        unreadInfos: [maya, liam, planner, writer].map(({ roomId }, index) => ({
          roomId,
          total: 1,
          highlight: index % 2 === 0 ? 1 : 0,
        })),
      });
    });

    for (const [id, label, query, hidden] of [
      ['dms', 'DMs', 'maya', liam.roomId],
      ['agents', 'Agents', 'planner', writer.roomId],
    ] as const) {
      expect(highlights(id)).toEqual([true]);
      selectTab(renderer, id);
      expect(highlights(id)).toEqual([]);
      act(() => {
        renderer.root.findByType('input').props.onChange({ currentTarget: { value: query } });
      });
      expect(highlights(id)).toEqual([false]);
      expect(tab(id).props['aria-label']).toBe(`${label}, unread messages`);
      act(() => store.set(roomToUnreadAtom, { type: 'DELETE', roomId: hidden }));
      expect(highlights(id)).toEqual([]);
    }
    expect(highlights('dms')).toEqual([true]);
  });

  it('places search before the unselected All threads link on desktop', () => {
    const { renderer } = renderHome(['!room:example.org']);
    const [search] = findFields(renderer);
    const [link] = findAllThreadsLinks(renderer);

    expect(search?.props.className).toBe(searchFieldCss.NavSearchField);
    expect(link?.props.href).toBe('/threads/');
    expect(link?.parent?.parent?.props['aria-selected']).toBeUndefined();
    const category = renderer.root.findByProps({ className: homeSectionsCss.TopNavCategory });
    const shortcuts = category.findAll((node) => node === search || node === link);
    expect(shortcuts.map((node) => node.type)).toEqual(['button', 'a']);

    act(() => renderer.unmount());
  });

  it('leaves Find anything to the custom titlebar without hiding its other shortcuts', () => {
    vi.stubGlobal('mindroomDesktop', { customTitlebar: true });
    const { renderer } = renderHome(['!room:example.org']);
    expect(findFields(renderer)).toHaveLength(0);
    expect(findAllThreadsLinks(renderer)).toHaveLength(1);
    act(() => renderer.unmount());
  });

  it('offers create and join from the Outside spaces header when rooms exist', () => {
    const { renderer } = renderHome(['!room:example.org']);

    expectPopulatedAddRoomsMenuWorks(renderer);
    expect(findFields(renderer)).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-live-dock': true })).toHaveLength(1);
    expect(
      renderer.root
        .findByProps({ 'data-page-nav-content': true })
        .findAllByProps({ 'data-live-dock': true })
    ).toHaveLength(0);

    act(() => renderer.unmount());
  });

  it('shows the empty state only when both unspaced rooms and space sections are empty', () => {
    const { renderer, store } = renderHome([]);

    expect(renderer.root.findAllByProps({ 'data-empty-layout': 'true' })).toHaveLength(1);
    expect(findAllThreadsLinks(renderer)).toHaveLength(1);
    expect(openHomeOptions(renderer).findAll(activitySwitch)).toHaveLength(0);
    expectEmptyRoomActionsWork(renderer);
    const [createSpace] = homeActions(renderer, 'create-space');
    expect(textOf(createSpace!).trim()).toBe('Create Space');
    expectCreateSpaceStaysInHome(createSpace!, store, { onCreated: expect.any(Function) });
    expect(homeActions(renderer, 'new-space')).toHaveLength(0);
    expect(findFields(renderer)).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-live-dock': true })).toHaveLength(1);

    act(() => renderer.unmount());
  });

  const mountEmptyHome = () => {
    closedState.atom = makeClosedNavCategoriesAtom(homeState.userId);
    const store = makeStore([]);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    onTestFinished(() => {
      act(() => root.unmount());
      host.remove();
    });
    act(() => root.render(React.createElement(Provider, { store }, React.createElement(Home))));
    return {
      store,
      createSpace: host.querySelector<HTMLButtonElement>('[data-home-room-action="create-space"]')!,
      spaceHeader: (id: string) =>
        host.querySelector(`button[data-category-id="home|space|${id}"]`),
      syncRooms: (rooms: string[]) =>
        act(() => store.set(allRoomsAtom, { type: 'INITIALIZE', rooms })),
    };
  };

  const settleFocus = () =>
    act(async () => {
      await Promise.resolve();
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    });

  it.each(['before', 'after'])(
    'focuses the newly created Space when sync arrives %s the dialog closes',
    async (order) => {
      const { store, createSpace, spaceHeader, syncRooms } = mountEmptyHome();
      const created = '!work:example.org';
      const other = '!garden:example.org';
      createSpace.focus();
      act(() => createSpace.click());
      const { onCreated } = store.get(createSpaceModalAtom)!;
      expect(onCreated).toBeTypeOf('function');

      if (order === 'before') {
        syncRooms([other, created]);
        await settleFocus();
        expect(document.activeElement).toBe(document.body);
      }
      act(() => {
        store.set(createSpaceModalAtom, undefined);
        onCreated?.(created);
      });
      if (order === 'after') {
        syncRooms([other]);
        await settleFocus();
        expect(document.activeElement).toBe(document.body);
        syncRooms([other, created]);
      }
      await settleFocus();
      expect(document.activeElement).toBe(spaceHeader(created));
    }
  );

  it.each([false, true])(
    'does not move focus on unrelated sync (Create Space cancelled: %s)',
    async (cancelled) => {
      const { store, createSpace, syncRooms } = mountEmptyHome();
      if (cancelled) {
        act(() => createSpace.click());
        act(() => store.set(createSpaceModalAtom, undefined));
      }
      expect(document.activeElement).toBe(document.body);
      syncRooms(['!room:example.org']);
      await settleFocus();
      expect(document.activeElement).toBe(document.body);
    }
  );

  it('opens a single-space all-spaced Home expanded with an empty drop target and global activity times', () => {
    const { renderer } = renderHome(
      [
        '!work:example.org',
        '!design:example.org',
        '!planning:example.org',
        '!sketches:example.org',
      ],
      {
        '!design:example.org': ['!work:example.org'],
        '!planning:example.org': ['!work:example.org'],
        '!sketches:example.org': ['!design:example.org'],
      }
    );

    expect(renderer.root.findAllByProps({ 'data-empty-layout': 'true' })).toHaveLength(0);
    expect(
      renderer.root.findByProps({ 'data-testid': 'room-nav-category' }).props['data-section-drop']
    ).toBe('home');
    expect(renderer.root.findAllByProps(outsideOptions)).toHaveLength(0);
    const menu = openHomeOptions(renderer);
    expect(menu.findAll(isSortRoomsTrigger)).toHaveLength(0);
    act(() => {
      menu.find(activitySwitch).props.onClick();
    });
    expect(sortState.setShowTimes).toHaveBeenCalledWith(true);

    const sections = renderer.root.findAll(
      (node) => typeof node.type === 'string' && 'data-space-section' in node.props
    );
    expect(
      sections.map((node) => ({
        spaceId: node.props['data-space-section'],
        categoryId: node.props['data-category-id'],
        closed: node.props['data-closed'],
        listed: node.props['data-listed-rooms'],
        subtree: node.props['data-subtree-rooms'],
        roomPath: node.props['data-room-path'],
        showOverview: node.props['data-show-overview'],
        quietUnread: node.props['data-quiet-unread'],
        pinMode: node.props['data-pin-mode'],
      }))
    ).toEqual([
      {
        spaceId: '!work:example.org',
        categoryId: 'home|space|!work:example.org',
        closed: 'false',
        listed: '!planning:example.org',
        subtree: '!planning:example.org,!sketches:example.org',
        roomPath: '/home/!sample',
        showOverview: 'true',
        quietUnread: 'true',
        pinMode: 'toggle',
      },
      {
        spaceId: '!design:example.org',
        categoryId: 'home|space|!design:example.org',
        closed: 'false',
        listed: '!sketches:example.org',
        subtree: '!sketches:example.org',
        roomPath: '/home/!sample',
        showOverview: 'true',
        quietUnread: 'true',
        pinMode: 'toggle',
      },
    ]);

    // HomeHeader Mark as Read covers all visible rooms (including spaced rooms).
    openHomeOptions(renderer);
    expect(
      renderer.root.findByProps({
        'data-mark-read-rooms': '!sketches:example.org,!planning:example.org',
      })
    ).toBeDefined();

    act(() => renderer.unmount());
  });

  it('collapses multi-space all-spaced Home by default without a sort menu for empty Rooms', () => {
    const { renderer } = renderHome(
      [
        '!work:example.org',
        '!design:example.org',
        '!planning:example.org',
        '!sketches:example.org',
        '!garden:example.org',
        '!plants:example.org',
      ],
      {
        '!design:example.org': ['!work:example.org'],
        '!planning:example.org': ['!work:example.org'],
        '!sketches:example.org': ['!design:example.org'],
        '!plants:example.org': ['!garden:example.org'],
      }
    );

    expect(renderer.root.findAllByProps({ 'data-empty-layout': 'true' })).toHaveLength(0);
    expect(
      renderer.root.findByProps({ 'data-testid': 'room-nav-category' }).props['data-section-drop']
    ).toBe('home');

    // Top-level spaces start collapsed; nested Design Team stays hidden inside collapsed Work.
    const sections = renderer.root.findAll(
      (node) => typeof node.type === 'string' && 'data-space-section' in node.props
    );
    expect(
      sections.map((node) => ({
        spaceId: node.props['data-space-section'],
        closed: node.props['data-closed'],
        subtree: node.props['data-subtree-rooms'],
      }))
    ).toEqual([
      {
        spaceId: '!garden:example.org',
        closed: 'true',
        subtree: '!plants:example.org',
      },
      {
        spaceId: '!work:example.org',
        closed: 'true',
        subtree: '!planning:example.org,!sketches:example.org',
      },
    ]);

    act(() => renderer.unmount());
  });

  it.each([
    ['!sketches:example.org', '!design:example.org', 1500, false],
    ['!beta:example.org', undefined, 3000, true],
  ] as const)(
    'retains %s with its own row affordances when the outer Spaces group folds',
    (selected, owner, ts, subRoom) => {
      const rooms = [
        '!work:example.org',
        '!design:example.org',
        '!sketches:example.org',
        '!beta:example.org',
      ];
      const store = makeStore(
        rooms,
        {
          '!design:example.org': ['!work:example.org'],
          '!sketches:example.org': ['!design:example.org'],
          '!beta:example.org': ['!sketches:example.org'],
        },
        ['!sketches:example.org']
      );
      homeState.selectedRoomId = selected;
      sortState.showTimes = true;
      const { renderer } = renderHome(rooms, {}, store);
      act(() => store.set(closedState.atom!, { type: 'PUT', categoryId: 'home|spaces' }));
      const row = renderer.root.findByProps({ 'data-room-nav-item': selected });
      expect(row.props['data-remove-from-space']).toBe(owner);
      expect(row.props['data-activity-ts']).toBe(ts);
      expect(row.props['data-subroom']).toBe(subRoom);
      expect(sectionDropIds).not.toContain('home|spaces');
      act(() => renderer.unmount());
    }
  );

  it('gives Home Options a lone touch target', () => {
    const { renderer } = renderHome(['!room:example.org']);
    onTestFinished(() => {
      act(() => renderer.unmount());
    });
    const trigger = renderer.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Home Options'
    );
    expect(trigger.props.className).toBe(ListHeaderAction);
    const classes = ListHeaderAction.split(' ');
    expect(classes).toContain(LoneTouchTarget);
    expect(classes).not.toContain(PairedTouchTarget);
  });

  it('passes both unspaced and spaced visible rooms to HomeHeader Mark as Read', () => {
    const { renderer } = renderHome(
      ['!room:example.org', '!work:example.org', '!planning:example.org'],
      { '!planning:example.org': ['!work:example.org'] }
    );

    expect(
      renderer.root.findAll(
        (node) => typeof node.type === 'string' && node.props['data-testid'] === 'room-nav-category'
      )
    ).toHaveLength(1);
    openHomeOptions(renderer);
    expect(
      renderer.root.findByProps({
        'data-mark-read-rooms': '!room:example.org,!planning:example.org',
      })
    ).toBeDefined();

    act(() => renderer.unmount());
  });

  it('wraps unspaced Rooms (with HOME_ROOM_LIST section drop) and space sections in one SortableRoomGroup with cross-section moves', () => {
    const { renderer } = renderHome(
      ['!room:example.org', '!work:example.org', '!planning:example.org'],
      { '!planning:example.org': ['!work:example.org'] }
    );

    const groups = renderer.root.findAll(
      (node) => typeof node.type === 'string' && node.props['data-sortable-group'] === 'true'
    );
    expect(groups).toHaveLength(1);
    expect(groupProps.at(-1)).toEqual({
      canMoveRoom: expect.any(Function),
      onMoveRoom: expect.any(Function),
    });
    expect(sectionDropIds).toContain('home');
    expect(sectionDropIds.every((id) => id === 'home')).toBe(true);

    const group = groups[0]!;
    expect(
      group.findAll(
        (node) =>
          typeof node.type === 'string' &&
          node.props['data-testid'] === 'room-nav-category' &&
          node.props['data-section-drop'] === 'home'
      )
    ).toHaveLength(1);
    const workSections = group.findAll(
      (node) =>
        typeof node.type === 'string' && node.props['data-space-section'] === '!work:example.org'
    );
    expect(workSections).toHaveLength(1);
    expect(workSections[0]?.props['data-closed']).toBe('true');

    act(() => renderer.unmount());
  });

  it('leaves search to the phone top bar and links to the full-screen threads page', () => {
    screen.size = 'Mobile';
    const { renderer } = renderHome(['!room:example.org']);
    const [link] = findAllThreadsLinks(renderer);

    expect(findFields(renderer)).toHaveLength(0);
    expect(link?.props.href).toBe('/threads/');
    expect(link?.parent?.parent?.props['aria-selected']).toBeUndefined();
    expectPopulatedAddRoomsMenuWorks(renderer);

    act(() => renderer.unmount());
  });

  it('sorts in Outside spaces options and toggles activity times in Home Options', () => {
    const { renderer, store } = renderHome(['!room:example.org', '!beta:example.org']);

    expect(
      renderer.root.findByProps({ 'data-sortable-list': 'home' }).props['data-reorder-disabled']
    ).toBe('false');
    expect(
      renderer.root
        .findAll((node) => typeof node.type === 'string' && 'data-home-room-row' in node.props)
        .map((node) => [node.props['data-home-room-row'], node.props['data-activity-ts']])
    ).toEqual([
      ['!room:example.org', ''],
      ['!beta:example.org', ''],
    ]);

    const homeMenu = openHomeOptions(renderer);
    expect(homeMenu.findAll(isSortRoomsTrigger)).toHaveLength(0);
    act(() => {
      homeMenu.find(activitySwitch).props.onClick();
    });
    expect(sortState.setShowTimes).toHaveBeenCalledWith(true);
    act(() => focusTrapState.options?.onDeactivate?.());

    const openSort = () => {
      const button = renderer.root.find(
        (node) =>
          node.type === 'button' && node.props['aria-label'] === outsideOptions['aria-label']
      );
      act(() => {
        button.props.onClick(fakeAnchorEvent);
      });
      expect(button.props['aria-expanded']).toBe(true);
      return renderer.root.findByProps({ role: 'menu', ...outsideOptions });
    };
    const outsideMenu = openSort();
    expect(outsideMenu.findAll(isSortRoomsTrigger)).toHaveLength(0);
    expect(outsideMenu.findAll(activitySwitch)).toHaveLength(0);
    const recentItem = outsideMenu.find(
      (node) => node.props.role === 'menuitemradio' && textOf(node).includes('Recent activity')
    );
    act(() => {
      recentItem.props.onClick();
    });
    expect(sortState.setMode).toHaveBeenCalledWith('home', 'recent', [
      '!room:example.org',
      '!beta:example.org',
    ]);

    // Re-render in Recent + showTimes: rows reorder by activity, timestamps pass through, reorder is disabled.
    sortState.mode = 'recent';
    sortState.showTimes = true;
    act(() => {
      renderer.update(React.createElement(Provider, { store }, React.createElement(Home)));
    });
    expect(
      renderer.root.findByProps({ 'data-sortable-list': 'home' }).props['data-reorder-disabled']
    ).toBe('true');
    expect(
      renderer.root
        .findAll((node) => typeof node.type === 'string' && 'data-home-room-row' in node.props)
        .map((node) => [node.props['data-home-room-row'], node.props['data-activity-ts']])
    ).toEqual([
      ['!beta:example.org', 3000],
      ['!room:example.org', 1000],
    ]);

    // Switching to Custom order from Recent freezes the current order.
    const customItem = openSort().find(
      (node) => node.props.role === 'menuitemradio' && textOf(node).includes('Custom order')
    );
    act(() => {
      customItem.props.onClick();
    });
    expect(sortState.setMode).toHaveBeenLastCalledWith('home', 'manual', [
      '!beta:example.org',
      '!room:example.org',
    ]);

    act(() => renderer.unmount());
  });

  it('keeps Outside spaces options closed when an unspaced room returns', () => {
    const roomId = '!room:example.org';
    const spaceId = '!work:example.org';
    const { renderer, store } = renderHome([roomId, spaceId]);
    const buttons = () =>
      renderer.root.findAll(
        (node) =>
          node.type === 'button' && node.props['aria-label'] === outsideOptions['aria-label']
      );
    const menuProps = { role: 'menu', ...outsideOptions };
    const updateSpaceChildren = (children: string[]) =>
      act(() =>
        store.set(roomToParentsAtom, { type: 'PUT', parent: spaceId, children, chatRoom: false })
      );

    act(() => {
      buttons()[0]!.props.onClick(fakeAnchorEvent);
    });
    expect(renderer.root.findByProps(menuProps)).toBeDefined();

    updateSpaceChildren([roomId]);
    expect(buttons()).toHaveLength(0);
    expect(renderer.root.findAllByProps(menuProps)).toHaveLength(0);

    updateSpaceChildren([]);
    expect(renderer.root.findAllByProps(menuProps)).toHaveLength(0);
    expect(buttons()[0]!.props['aria-expanded']).toBe(false);

    act(() => renderer.unmount());
  });

  it('keeps one creation action per header when Outside spaces and Spaces are folded', () => {
    const { renderer, store } = renderHome(['!room:example.org', '!work:example.org']);
    const header = (name: string) =>
      renderer.root.find((node) => node.type === 'button' && node.props['aria-label'] === name);
    const addRooms = header('Add rooms');
    const newSpace = header('New Space');
    for (const categoryId of ['home|room', 'home|spaces']) {
      act(() => store.set(closedState.atom!, { type: 'PUT', categoryId }));
    }
    expect(homeActions(renderer, 'add')).toEqual([addRooms]);
    expect(homeActions(renderer, 'new-space')).toEqual([newSpace]);
    expectCreateSpaceStaysInHome(newSpace, store);
    act(() => {
      addRooms.props.onClick(fakeAnchorEvent);
    });
    const [entry] = homeActions(renderer, 'create-space');
    expect(textOf(entry!).trim()).toBe('New Space');
    expectCreateSpaceStaysInHome(entry!, store);
    expect(homeActions(renderer, 'create-space')).toHaveLength(0);
    act(() => renderer.unmount());
  });

  it('uses only Add rooms as the Rooms drop target inside the group on all-spaced Home', () => {
    const { renderer } = renderHome(['!work:example.org', '!planning:example.org'], {
      '!planning:example.org': ['!work:example.org'],
    });
    const group = renderer.root.findByProps({ 'data-sortable-group': 'true' });
    const dropZone = group.find(
      (node) => typeof node.type === 'string' && node.props['data-section-drop'] === 'home'
    );
    const [addRooms] = homeActions(renderer, 'add');
    const [newSpace] = homeActions(renderer, 'new-space');
    expect(dropZone.findAll((node) => node === addRooms || node === newSpace)).toEqual([addRooms]);
    expectPopulatedAddRoomsMenuWorks(renderer);
    act(() => renderer.unmount());
  });

  it('hides Home space creation when the deployment does not offer it', () => {
    homeState.createSpaceOffered = false;
    const { renderer } = renderHome(['!room:example.org']);
    expect(homeActions(renderer, 'new-space')).toHaveLength(0);
    act(() => {
      homeActions(renderer, 'add')[0]!.props.onClick(fakeAnchorEvent);
    });
    expect(homeActions(renderer, 'create-space')).toHaveLength(0);
    expect(homeActions(renderer, 'create')).toHaveLength(1);
    act(() => renderer.unmount());

    const { renderer: empty } = renderHome([]);
    expect(homeActions(empty, 'create-space')).toHaveLength(0);
    act(() => empty.unmount());
  });

  it('keeps people in their own Home tabs, scopes shortcuts, and marks all Home rooms read', () => {
    homeState.directRooms = [
      makeDm('!dm-maya:example.org', '@maya:example.org', 2, 5000),
      makeDm('!dm-group:example.org', '@mindroom_dev:example.org', 3, 4500),
      makeDm('!dm-dev:example.org', '@mindroom_dev:example.org', 2, 4000),
    ];
    homeState.homeAgents = [
      {
        userId: '@mindroom_dev:example.org',
        name: 'DevAgent',
        roomIds: ['!room:example.org'],
        direct: { roomId: '!dm-dev:example.org', waiting: false },
        lastUsedTs: 3000,
      },
      {
        userId: '@mindroom_researcher:example.org',
        name: 'Researcher',
        roomIds: ['!room:example.org'],
        lastUsedTs: 2000,
      },
    ];

    sortState.showTimes = true;
    const { renderer } = renderHome(['!room:example.org']);

    expect(renderer.root.findAllByProps({ 'data-testid': 'home-direct-section' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-testid': 'home-agents-section' })).toHaveLength(0);
    expect(shortcutCalls.at(-1)).toEqual(['!room:example.org']);
    selectTab(renderer, 'dms');
    expect(openHomeOptions(renderer).findAll(activitySwitch)).toHaveLength(0);
    act(() => focusTrapState.options?.onDeactivate?.());
    const dmSection = renderer.root.findByProps({ 'data-testid': 'home-direct-section' });
    expect(
      dmSection
        .findAll((n) => typeof n.type === 'string' && 'data-room-nav-item' in n.props)
        .map((n) => ({
          id: n.props['data-room-nav-item'],
          link: n.props['data-link-path'],
          direct: n.props['data-direct'],
          time: n.props['data-activity-ts'],
        }))
    ).toEqual([
      {
        id: '!dm-maya:example.org',
        link: '/home/!dm-maya:example.org',
        direct: 'true',
        time: undefined,
      },
      {
        id: '!dm-group:example.org',
        link: '/home/!dm-group:example.org',
        direct: 'true',
        time: undefined,
      },
    ]);

    expect(shortcutCalls.at(-1)).toEqual(['!dm-maya:example.org', '!dm-group:example.org']);
    selectTab(renderer, 'agents');
    expect(renderer.root.findAllByProps({ 'data-testid': 'home-direct-section' })).toHaveLength(0);
    const agentsSection = renderer.root.findByProps({ 'data-testid': 'home-agents-section' });
    expect(
      agentsSection
        .findAll((n) => typeof n.type === 'string' && 'data-room-nav-item' in n.props)
        .map((n) => ({
          id: n.props['data-room-nav-item'],
          link: n.props['data-link-path'],
          name: n.props['data-name-override'],
          direct: n.props['data-direct'],
          time: n.props['data-activity-ts'],
        }))
    ).toEqual([
      {
        id: '!dm-dev:example.org',
        link: '/home/!dm-dev:example.org',
        name: 'DevAgent',
        direct: 'true',
        time: undefined,
      },
    ]);

    expect(
      agentsSection.findAll(
        (n) =>
          n.type === 'button' &&
          n.props['data-home-agent-id'] === '@mindroom_researcher:example.org'
      )
    ).toHaveLength(1);

    expect(shortcutCalls.at(-1)).toEqual(['!dm-dev:example.org']);
    expect(openHomeOptions(renderer).findAll(activitySwitch)).toHaveLength(0);
    expect(
      renderer.root.findByProps({
        'data-mark-read-rooms':
          '!room:example.org,!dm-maya:example.org,!dm-group:example.org,!dm-dev:example.org',
      })
    ).toBeDefined();

    act(() => renderer.unmount());
  });

  it('keeps the room creation and move targets stable on a DM-only account', () => {
    homeState.directRooms = [makeDm('!dm-liam:example.org', '@liam:example.org')];
    const { renderer, store } = renderHome([]);
    expect(renderer.root.findAllByProps({ 'data-empty-layout': 'true' })).toHaveLength(0);
    const group = renderer.root.findByProps({ 'data-sortable-group': 'true' });
    const [addRooms] = homeActions(renderer, 'add');
    const [newSpace] = homeActions(renderer, 'new-space');
    expect(group.findAll((node) => node === addRooms || node === newSpace)).toEqual([
      addRooms,
      newSpace,
    ]);
    expectPopulatedAddRoomsMenuWorks(renderer);
    act(() => store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!work:example.org'] }));
    expect(group.findByProps({ 'data-space-section': '!work:example.org' })).toBeDefined();
    expect(homeActions(renderer, 'add')[0]).toBe(addRooms);
    expect(homeActions(renderer, 'new-space')[0]).toBe(newSpace);
    act(() => renderer.unmount());
  });

  it('shows a filtered-out DM when its new room name matches the current filter', () => {
    const dm = Object.assign(
      new EventEmitter(),
      makeDm('!person:example.org', '@person:example.org')
    );
    homeState.directRooms = [dm];
    const { renderer } = renderHome(['!room:example.org']);
    selectTab(renderer, 'dms');
    const field = () => renderer.root.findByType('input');
    const row = { 'data-room-nav-item': dm.roomId };
    act(() => {
      field().props.onChange({ currentTarget: { value: 'Planning' } });
    });
    expect(renderer.root.findAllByProps(row)).toHaveLength(0);

    act(() => {
      dm.name = 'Planning notes';
      dm.emit(RoomEvent.Name, dm);
    });
    expect(renderer.root.findByProps(row)).toBeDefined();
    expect(field().props.value).toBe('Planning');
    act(() => renderer.unmount());
    expect(dm.listenerCount(RoomEvent.Name)).toBe(0);
  });

  it('re-splits Direct messages and Agents on DM membership, summary, and router roster updates even when homeAgents stays empty', () => {
    const client = getMockClient();
    const routerId = '@mindroom_router:example.org';
    const customBotId = '@studio_helper:example.org';

    let unlistedJoined = 2;
    const unlistedMembers = [
      { userId: '@alice:example.org', membership: 'join' },
      { userId: '@mindroom_unlisted:example.org', membership: 'join' },
    ];
    const unlistedDm = Object.assign(new EventEmitter(), {
      roomId: '!dm-unlisted:example.org',
      name: 'Unlisted Agent',
      myUserId: '@alice:example.org',
      getJoinedMemberCount: () => unlistedJoined,
      getInvitedMemberCount: () => 0,
      getLastActiveTimestamp: () => 2000,
      getAvatarFallbackMember: () => ({
        userId: '@mindroom_unlisted:example.org',
        getMxcAvatarUrl: () => null,
      }),
      getMembers: () => unlistedMembers,
      getMember: (userId: string) => unlistedMembers.find((m) => m.userId === userId) ?? null,
      currentState: { getStateEvents: () => [] },
    });

    let hasRoster = false;
    const customStateEvents = (type: string, stateKey?: string) => {
      if (!hasRoster) return stateKey === undefined ? [] : null;
      const byType: Record<
        string,
        { stateKey: string; sender: string; content: Record<string, unknown> }[]
      > = {
        'm.room.power_levels': [
          {
            stateKey: '',
            sender: routerId,
            content: { users_default: 0, state_default: 50, users: { [routerId]: 100 } },
          },
        ],
        'io.mindroom.router': [{ stateKey: '', sender: routerId, content: { user_id: routerId } }],
        'io.mindroom.accounts': [
          { stateKey: routerId, sender: routerId, content: { accounts: [customBotId] } },
        ],
      };
      const events = (byType[type] ?? []).map((entry) => ({
        getType: () => type,
        getStateKey: () => entry.stateKey,
        getSender: () => entry.sender,
        getContent: () => entry.content,
        getWireContent: () => entry.content,
      }));
      if (stateKey === undefined) return events;
      return events.find((e) => e.getStateKey() === stateKey) ?? null;
    };
    const customMembers = [
      { userId: '@alice:example.org', membership: 'join' },
      { userId: customBotId, membership: 'join' },
    ];
    const customDm = Object.assign(new EventEmitter(), {
      roomId: '!dm-custom:example.org',
      name: 'Studio Helper',
      myUserId: '@alice:example.org',
      getJoinedMemberCount: () => 2,
      getInvitedMemberCount: () => 0,
      getLastActiveTimestamp: () => 1500,
      getAvatarFallbackMember: () => ({ userId: customBotId, getMxcAvatarUrl: () => null }),
      getMembers: () => customMembers,
      getMember: (userId: string) => customMembers.find((m) => m.userId === userId) ?? null,
      currentState: { getStateEvents: customStateEvents },
    });

    homeState.homeAgents = [];
    homeState.directRooms = [unlistedDm, customDm];
    const { renderer } = renderHome(['!room:example.org']);

    const sectionRoomIds = (testId: string) =>
      renderer.root
        .findAll((n) => typeof n.type === 'string' && n.props['data-testid'] === testId)
        .flatMap((section) =>
          section
            .findAll((n) => typeof n.type === 'string' && 'data-room-nav-item' in n.props)
            .map((n) => n.props['data-room-nav-item'])
        );
    const dmRoomIds = () => {
      selectTab(renderer, 'dms');
      return sectionRoomIds('home-direct-section');
    };
    const agentRoomIds = () => {
      selectTab(renderer, 'agents');
      return sectionRoomIds('home-agents-section');
    };

    expect(agentRoomIds()).toEqual(['!dm-unlisted:example.org']);
    expect(dmRoomIds()).toEqual(['!dm-custom:example.org']);

    // 1. Third person joins the unlisted agent DM: moves from Agents to Direct messages via RoomStateEvent.Members.
    unlistedJoined = 3;
    unlistedMembers.push({ userId: '@bob:example.org', membership: 'join' });
    act(() => {
      client.emit(RoomStateEvent.Members, {}, { roomId: '!dm-unlisted:example.org' });
    });
    expect(agentRoomIds()).toEqual([]);
    expect(dmRoomIds()).toEqual(['!dm-unlisted:example.org', '!dm-custom:example.org']);

    // 2. Third person leaves and RoomEvent.Summary restores member count to 2: moves back to Agents.
    unlistedJoined = 2;
    unlistedMembers.pop();
    act(() => {
      unlistedDm.emit(RoomEvent.Summary, {
        'm.joined_member_count': 2,
        'm.invited_member_count': 0,
      });
    });
    expect(agentRoomIds()).toEqual(['!dm-unlisted:example.org']);
    expect(dmRoomIds()).toEqual(['!dm-custom:example.org']);

    // 3. Trusted router roster arrives for custom-username DM: moves from Direct messages into Agents.
    hasRoster = true;
    act(() => {
      client.emit(
        RoomStateEvent.Events,
        {
          getType: () => 'io.mindroom.accounts',
          getRoomId: () => '!dm-custom:example.org',
        },
        { roomId: '!dm-custom:example.org' },
        null
      );
    });
    expect(agentRoomIds()).toEqual(['!dm-unlisted:example.org', '!dm-custom:example.org']);
    expect(dmRoomIds()).toEqual([]);

    act(() => renderer.unmount());
    expect(unlistedDm.listenerCount(RoomEvent.Summary)).toBe(0);
    expect(customDm.listenerCount(RoomEvent.Summary)).toBe(0);
  });

  it('ranks live agent DMs above room-only agents, promotes on live RoomEvent.Timeline, and skips re-splits once already first', () => {
    const client = getMockClient();
    let dmLastActive = 1000;
    let lastActiveReads = 0;
    const firstDm = makeDm('!dm-first:example.org', '@mindroom_first:example.org', 2, 2000);
    const unlistedMembers = [
      { userId: '@alice:example.org', membership: 'join' },
      { userId: '@mindroom_unlisted:example.org', membership: 'join' },
    ];
    const unlistedDm = Object.assign(new EventEmitter(), {
      roomId: '!dm-unlisted:example.org',
      name: 'Unlisted Agent',
      myUserId: '@alice:example.org',
      getJoinedMemberCount: () => 2,
      getInvitedMemberCount: () => 0,
      getLastActiveTimestamp: () => {
        lastActiveReads += 1;
        return dmLastActive;
      },
      getAvatarFallbackMember: () => ({
        userId: '@mindroom_unlisted:example.org',
        getMxcAvatarUrl: () => null,
      }),
      getMembers: () => unlistedMembers,
      getMember: (userId: string) => unlistedMembers.find((m) => m.userId === userId) ?? null,
      currentState: { getStateEvents: () => [] },
    });

    homeState.homeAgents = [
      {
        userId: '@mindroom_shared:example.org',
        name: 'Shared Agent',
        roomIds: ['!room:example.org'],
        lastUsedTs: 5000,
      },
    ];
    homeState.directRooms = [firstDm, unlistedDm];
    const { renderer } = renderHome(['!room:example.org']);

    const agentOrder = () =>
      renderer.root
        .findAll(
          (n) => typeof n.type === 'string' && n.props['data-testid'] === 'home-agents-section'
        )
        .flatMap((section) =>
          section
            .findAll(
              (n) =>
                typeof n.type === 'string' &&
                ('data-home-agent-id' in n.props || 'data-room-nav-item' in n.props)
            )
            .map((n) => n.props['data-home-agent-id'] ?? n.props['data-room-nav-item'])
        );

    selectTab(renderer, 'agents');
    expect(agentOrder()).toEqual([
      '!dm-first:example.org',
      '!dm-unlisted:example.org',
      '@mindroom_shared:example.org',
    ]);

    // State events and edits on the DM do not trigger a re-split.
    lastActiveReads = 0;
    act(() => {
      client.emit(
        RoomEvent.Timeline,
        { isState: () => true, getRelation: () => null },
        unlistedDm,
        false,
        false,
        { liveEvent: true }
      );
      client.emit(
        RoomEvent.Timeline,
        { isState: () => false, getRelation: () => ({ rel_type: RelationType.Replace }) },
        unlistedDm,
        false,
        false,
        { liveEvent: true }
      );
    });
    expect(lastActiveReads).toBe(0);

    // A newer live reply in the second DM promotes it to #1 above the other live DM.
    dmLastActive = 3000;
    act(() => {
      client.emit(
        RoomEvent.Timeline,
        { isState: () => false, getRelation: () => null },
        unlistedDm,
        false,
        false,
        { liveEvent: true }
      );
    });
    expect(agentOrder()).toEqual([
      '!dm-unlisted:example.org',
      '!dm-first:example.org',
      '@mindroom_shared:example.org',
    ]);

    // Once already #1 in Agents, a subsequent live reply does not trigger an extra re-split.
    lastActiveReads = 0;
    dmLastActive = 4000;
    act(() => {
      client.emit(
        RoomEvent.Timeline,
        { isState: () => false, getRelation: () => null },
        unlistedDm,
        false,
        false,
        { liveEvent: true }
      );
    });
    expect(lastActiveReads).toBe(0);
    expect(agentOrder()).toEqual([
      '!dm-unlisted:example.org',
      '!dm-first:example.org',
      '@mindroom_shared:example.org',
    ]);

    act(() => renderer.unmount());
    expect(client.listenerCount(RoomEvent.Timeline)).toBe(0);
  });

  it('isolates filters on a live account switch', () => {
    const { renderer, store } = renderHome(['!room:example.org']);
    selectTab(renderer, 'agents');
    act(() => {
      renderer.root.findByType('input').props.onChange({ currentTarget: { value: 'dev' } });
    });
    homeState.userId = '@bob:example.org';
    act(() => renderer.update(React.createElement(Provider, { store }, React.createElement(Home))));
    selectTab(renderer, 'agents');
    expect(renderer.root.findByType('input').props.value).toBe('');
    act(() => renderer.unmount());
  });
});
