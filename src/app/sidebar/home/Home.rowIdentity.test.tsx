// @vitest-environment jsdom
import React, { useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { atom, Provider, createStore } from 'jotai';
import { createClient, MatrixEvent, Room, RoomEvent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  publishKnownMindroomAgents,
  registerTrustClient,
} from '../../matrix/protocol/agentTrustStore';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../../matrix/protocol/routerBinding';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { Home } from './Home';
import { HomeListTabs, HomePeopleFilter } from './HomeListControls';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import type { HomeAgent } from './homeAgents';

// A room row keeps state of its own, such as an open Leave prompt. When the list changes under
// it, that state must stay with its room, not with the row's position.

const { passthrough, subRooms, virtualizerKeys, directs, homeAgents, selection } = vi.hoisted(
  () => ({
    subRooms: { renderRoom: undefined as ((room: unknown) => React.ReactNode) | undefined },
    virtualizerKeys: { keyOf: undefined as ((index: number) => unknown) | undefined },
    passthrough: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    directs: { rooms: [] as Room[], client: undefined as MatrixClient | undefined },
    homeAgents: [] as HomeAgent[],
    selection: { roomId: undefined as string | undefined },
  })
);

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useLocation: () => ({ key: 'test' }),
  useNavigate: () => vi.fn(),
}));
vi.mock('focus-trap-react', () => ({ FocusTrap: passthrough }));
vi.mock('../../ui/glass/GlassPrimitives', () => ({ Line: 'hr', Menu: passthrough }));
vi.mock('../../ui/page/Page', () => ({
  PageNav: passthrough,
  PageNavContent: ({
    header,
    children,
    scrollRef,
  }: {
    scrollRef?: React.Ref<HTMLDivElement>;
    header: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div ref={scrollRef} data-page-nav-content>
      {header}
      {children}
    </div>
  ),
  PageNavHeader: passthrough,
}));
vi.mock('../../ui/nav/NavItem', () => ({
  NavButton: passthrough,
  NavCategory: passthrough,
  NavEmptyLayout: passthrough,
  NavItem: passthrough,
  NavItemContent: passthrough,
  NavLink: passthrough,
}));
vi.mock('../../ui/nav/NavCategoryHeader', () => ({
  NavCategoryHeader: passthrough,
}));
vi.mock('../../ui/VirtualTile', () => ({ VirtualTile: passthrough }));
vi.mock('../../rooms/join/JoinAddressPrompt', () => ({ JoinAddressPrompt: () => null }));
vi.mock('../room-nav/RoomNavCategoryButton', () => ({ RoomNavCategoryButton: passthrough }));
// The rows under a room read its state, which these rooms do not have; how Home draws them is kept.
vi.mock('../room-nav/SubRoomRows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../room-nav/SubRoomRows')>()),
  RoomBranch: ({
    parent,
    renderRow,
  }: React.ComponentProps<typeof import('../room-nav/SubRoomRows').RoomBranch>) => {
    subRooms.renderRoom = (room) => renderRow(room as Room, true);
    return renderRow(parent, false);
  },
}));
vi.mock('../room-nav/SortableRoomList', () => ({
  SortableRoomGroup: passthrough,
  useRoomSectionDrop: () => ({}),
  SortableRoomList: passthrough,
  // Remembers the room it first showed, as RoomNavItem remembers which prompt is open.
  SortableRoomRow: ({
    room,
    linkPath,
    subRoom,
    inBranch,
  }: {
    room: { roomId: string };
    linkPath: string;
    subRoom?: boolean;
    inBranch?: boolean;
  }) => {
    const [firstRoomId] = useState(room.roomId);
    return (
      <div
        data-row-room={room.roomId}
        data-first-room={firstRoomId}
        data-link={linkPath}
        data-sub-room={subRoom}
        data-in-branch={inBranch}
      />
    );
  },
}));
vi.mock('../../matrix/hooks/useMatrixClient', () => {
  const defaultClient = {
    getRoom: (roomId: string) => ({
      roomId,
      name: roomId.slice(1),
      isSpaceRoom: () => false,
      getMyMembership: () => 'join',
      getCanonicalAlias: () => null,
      getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => undefined }) }),
    }),
    getSafeUserId: () => '@alice:example.org',
    // No room order saved: the list is A to Z.
    getAccountData: () => undefined,
    on: () => undefined,
    off: () => undefined,
    removeListener: () => undefined,
  };
  return { useMatrixClient: () => directs.client ?? defaultClient };
});
vi.mock('../../navigation/useSelectedRoom', () => ({ useSelectedRoom: () => selection.roomId }));
vi.mock('../../routes/useHomeSelected', () => ({
  useHomeCreateSelected: () => false,
}));
vi.mock('../../ui/nav/useCategoryHandler', () => ({ useCategoryHandler: () => vi.fn() }));
vi.mock('../../routes/useNavToActivePathMapper', () => ({
  useNavToActivePathMapper: () => undefined,
}));
vi.mock('../../ui/nav/navScrollMemory', () => ({
  makeNavScrollMemoryKey: () => 'home',
  useNavScrollPosition: () => undefined,
  // Every row is on screen.
  useNavVirtualizer: (
    _key: string,
    { count, getItemKey }: { count: number; getItemKey?: (index: number) => unknown }
  ) => {
    virtualizerKeys.keyOf = getItemKey;
    return {
      getTotalSize: () => count * 36,
      getVirtualItems: () =>
        Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 36 })),
      measureElement: () => undefined,
    };
  },
}));
vi.mock('../../matrix/hooks/useRoomsNotificationPreferences', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/useRoomsNotificationPreferences')>()),
  getRoomNotificationMode: () => undefined,
  useRoomsNotificationPreferencesContext: () => ({}),
}));
const closedCategories = atom(new Set<string>());
const closedCategoriesView = atom(
  (get) => get(closedCategories),
  () => undefined
);
vi.mock('../../ui/nav/useClosedNavCategories', () => ({
  useClosedNavCategoriesAtom: () => closedCategoriesView,
}));
vi.mock('../../matrix/state/archivedRooms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/state/archivedRooms')>()),
  useVisibleRooms: (roomIds: string[]) => roomIds,
}));
vi.mock('../direct/useDirectRooms', () => ({
  useDirectRooms: () => directs.rooms,
  useDirectRoomIds: () => [],
}));
vi.mock('./homeAgents', () => ({
  useHomeAgents: () => homeAgents,
  startDirectChat: vi.fn(),
  agentNameIn: (_room: unknown, userId: string) => userId,
}));
vi.mock('./HomeDirectAndAgentSections', () => ({
  HomeDirectSection: ({ visibleRooms }: { visibleRooms: Room[] }) => (
    <div data-direct-rooms={visibleRooms.map(({ roomId }) => roomId)} />
  ),
  HomeAgentsSection: ({ visibleAgents }: { visibleAgents: Array<{ dmRoom?: Room }> }) => (
    <div
      data-agent-rooms={visibleAgents.flatMap(({ dmRoom }) => (dmRoom ? [dmRoom.roomId] : []))}
    />
  ),
}));
vi.mock('../../settings/railButtons', () => ({
  useOfferedRailButtons: () => ({ createSpace: true }),
  useRailButtons: () => ({ direct: true }),
}));
vi.mock('../threads/LiveThreadsDock', () => ({ LiveThreadsDock: () => null }));
vi.mock('../../notifications/MarkRoomsReadMenuItem', () => ({
  MarkRoomsReadMenuItem: () => null,
}));

const rows = (renderer: ReactTestRenderer) =>
  renderer.root
    .findAll((node) => typeof node.type === 'string' && 'data-row-room' in node.props)
    .map((node) => ({
      room: node.props['data-row-room'] as string,
      first: node.props['data-first-room'] as string,
      link: node.props['data-link'] as string,
      subRoom: node.props['data-sub-room'] as boolean | undefined,
      inBranch: node.props['data-in-branch'] as boolean | undefined,
    }));

const makeStore = (roomIds: string[]) => {
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: roomIds });
  store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
  store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents: new Map(), chatRooms: [] });
  return store;
};

const createHome = (element: React.ReactElement) =>
  create(element, {
    createNodeMock: (node) =>
      (node.props as { 'data-page-nav-content'?: boolean })['data-page-nav-content']
        ? document.createElement('div')
        : null,
  });

describe('Home room rows', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    subRooms.renderRoom = undefined;
    selection.roomId = undefined;
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  it('keep their state with their room when a room joins above them', () => {
    const store = makeStore(['!bees', '!compost']);
    act(() => {
      renderer = createHome(
        <Provider store={store}>
          <Home />
        </Provider>
      );
    });
    expect(rows(renderer!).map((row) => row.room)).toEqual(['!bees', '!compost']);

    act(() => {
      store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!bees', '!compost', '!apples'] });
    });

    const shown = rows(renderer!);
    expect(shown.map((row) => row.room)).toEqual(['!apples', '!bees', '!compost']);
    shown.forEach((row) => expect(row.first).toBe(row.room));
    shown.forEach((row) => expect(row.link).toBe(getHomeRoomPath(row.room)));
  });

  it('measure rows by room, whose height grows with the sub-rooms under them', () => {
    const store = makeStore(['!bees', '!compost']);
    act(() => {
      renderer = createHome(
        <Provider store={store}>
          <Home />
        </Provider>
      );
    });

    expect([0, 1].map((index) => virtualizerKeys.keyOf?.(index))).toEqual(['!bees', '!compost']);
  });

  it('keeps the selected top room mounted when the Rooms section folds and unfolds', () => {
    const store = makeStore(['!bees', '!compost']);
    selection.roomId = '!compost';
    act(() => {
      renderer = createHome(
        <Provider store={store}>
          <Home />
        </Provider>
      );
    });
    const activeRow = () => renderer!.root.findByProps({ 'data-row-room': '!compost' });
    const mounted = activeRow();
    act(() => store.set(closedCategories, new Set([makeNavCategoryId('home', 'room')])));
    expect(rows(renderer!).map((row) => row.room)).toEqual(['!compost']);
    expect(activeRow() === mounted).toBe(true);
    act(() => store.set(closedCategories, new Set()));
    expect(activeRow() === mounted).toBe(true);
  });

  it('uses branch chrome only on the rows rendered under another room', () => {
    const store = makeStore(['!bees']);
    act(() => {
      renderer = createHome(
        <Provider store={store}>
          <Home />
        </Provider>
      );
    });

    expect(rows(renderer!).map((row) => row.subRoom)).toEqual([undefined]);
    expect(rows(renderer!).map((row) => row.inBranch)).toEqual([undefined]);
    const under = subRooms.renderRoom?.({ roomId: '!bees-hives' });
    expect(React.isValidElement<{ inBranch?: boolean }>(under) && under.props.inBranch).toBe(true);
  });

  it('keeps browsing in memory for the same client only', () => {
    const store = makeStore([]);
    const panel = (shown: boolean) => <Provider store={store}>{shown && <Home />}</Provider>;
    const selectAgents = () => {
      renderer!.root.findByType(HomeListTabs).props.onSelect('agents');
    };
    try {
      directs.client = createClient({ baseUrl: 'https://example.org', userId: '@first:test' });
      act(() => {
        renderer = createHome(panel(true));
      });
      act(selectAgents);
      act(() => {
        renderer!.root.findByType(HomePeopleFilter).props.onChange('planning');
      });
      act(() => renderer!.update(panel(false)));
      act(() => renderer!.update(panel(true)));
      expect(renderer!.root.findByType(HomeListTabs).props.active).toBe('agents');
      expect(renderer!.root.findByType(HomePeopleFilter).props.value).toBe('planning');

      directs.client = createClient({ baseUrl: 'https://example.org', userId: '@second:test' });
      act(() => renderer!.update(panel(true)));
      expect(renderer!.root.findByType(HomeListTabs).props.active).toBe('rooms');
      act(selectAgents);
      expect(renderer!.root.findByType(HomePeopleFilter).props.value).toBe('');
    } finally {
      directs.client = undefined;
    }
  });
});

describe('Home direct sections', () => {
  const viewer = '@alice:example.org';
  const custom = '@planner:example.org';
  const router = '@mindroom_router:example.org';
  const roomId = '!direct:example.org';
  let renderer: ReactTestRenderer | undefined;
  let dispose: (() => void) | undefined;

  const state = (
    type: string,
    stateKey: string,
    content: Record<string, unknown>,
    sender = router
  ) =>
    new MatrixEvent({
      type,
      state_key: stateKey,
      room_id: roomId,
      sender,
      content,
      event_id: `$${type}${stateKey}`,
    });

  const mount = (trustState: MatrixEvent[] = []) => {
    const client = createClient({ baseUrl: 'https://example.org', userId: viewer });
    const room = new Room(roomId, client, viewer);
    room.currentState.setStateEvents([
      state('m.room.member', viewer, { membership: 'join' }, viewer),
      state('m.room.member', custom, { membership: 'join' }, custom),
      ...trustState,
    ]);
    client.store.storeRoom(room);
    dispose = registerTrustClient(client);
    directs.rooms = [room];
    directs.client = client;
    const store = makeStore([]);
    act(() => {
      renderer = createHome(
        <Provider store={store}>
          <Home />
        </Provider>
      );
    });
    return { client, room };
  };

  const inSection = (attr: 'data-direct-rooms' | 'data-agent-rooms'): unknown => {
    const tabId = attr === 'data-direct-rooms' ? 'dms' : 'agents';
    const tab = renderer!.root.findByProps({ 'data-home-tab': tabId });
    act(() => {
      tab.props.onClick();
    });
    return renderer!.root.findAll((node) => typeof node.type === 'string' && attr in node.props)[0]
      ?.props[attr];
  };

  afterEach(() => {
    act(() => renderer?.unmount());
    dispose?.();
    directs.client = undefined;
    directs.rooms = [];
  });

  it('moves a 1:1 custom-agent DM from Direct to Agents after discovery', () => {
    const { client } = mount();
    expect(inSection('data-direct-rooms')).toEqual([roomId]);
    expect(inSection('data-agent-rooms')).toEqual([]);

    act(() => publishKnownMindroomAgents(client, new Set([custom])));
    expect(inSection('data-direct-rooms')).toEqual([]);
    expect(inSection('data-agent-rooms')).toEqual([roomId]);
  });

  it.each([MINDROOM_ROUTER_STATE_EVENT, MINDROOM_ACCOUNTS_STATE_EVENT])(
    'moves a custom-agent DM back to Direct when %s is redacted',
    (type) => {
      const binding = state(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: router });
      const accounts = state(MINDROOM_ACCOUNTS_STATE_EVENT, router, { accounts: [custom] });
      const { client, room } = mount([
        state('m.room.power_levels', '', { users: { [router]: 100 } }),
        binding,
        accounts,
      ]);
      expect(inSection('data-agent-rooms')).toEqual([roomId]);
      expect(inSection('data-direct-rooms')).toEqual([]);

      const target = type === MINDROOM_ROUTER_STATE_EVENT ? binding : accounts;
      const redaction = new MatrixEvent({
        type: 'm.room.redaction',
        room_id: roomId,
        redacts: target.getId(),
        event_id: '$redaction',
      });
      act(() => {
        target.makeRedacted(redaction, room);
        client.emit(RoomEvent.Redaction, redaction, room);
      });
      expect(inSection('data-direct-rooms')).toEqual([roomId]);
      expect(inSection('data-agent-rooms')).toEqual([]);
    }
  );
});
