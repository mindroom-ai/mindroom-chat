import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Room } from 'matrix-js-sdk';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import { HomeAgentsSection, HomeDirectSection } from './HomeDirectAndAgentSections';
import type { HomeSidebarAgent } from './homeDirectSections';

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  startDirectChat: vi.fn(),
  activeRunsByRoom: new Map<string, Array<{ agentId: string }>>(),
}));

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

vi.mock('react-router-dom', () => ({ useNavigate: () => state.navigate }));

vi.mock('../../ui/directional', () => ({
  ownDirectionLine: {},
  revealDirectionControls: (value: string) => value,
}));

vi.mock('folds', async (importOriginal) => {
  const reactModule = await import('react');
  const box = ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
    reactModule.createElement('div', props, children);
  return {
    ...(await importOriginal<typeof import('folds')>()),
    Avatar: box,
    Badge: box,
    Box: box,
    Icon: (props: Record<string, unknown>) => reactModule.createElement('i', props),
    IconButton: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
      reactModule.createElement('button', props, children),
    Icons: {
      Category: 'Category',
      ChevronBottom: 'ChevronBottom',
      ChevronRight: 'ChevronRight',
      ChevronTop: 'ChevronTop',
      Message: 'Message',
      Plus: 'Plus',
    },
    Spinner: () => reactModule.createElement('span', { 'data-spinner': 'true' }),
    Text: ({
      as = 'span',
      children,
      ...props
    }: {
      as?: string;
      children?: React.ReactNode;
      [key: string]: unknown;
    }) => reactModule.createElement(as, props, children),
  };
});

vi.mock('../../ui/nav/NavItem', async () => {
  const reactModule = await import('react');
  const box = ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
    reactModule.createElement('div', props, children);
  return {
    NavButton: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
      reactModule.createElement('button', props, children),
    NavCategory: box,
    NavItem: box,
    NavItemContent: box,
    NavLink: ({ children, to, ...props }: { children?: React.ReactNode; to?: string }) =>
      reactModule.createElement('a', { href: to, ...props }, children),
  };
});

vi.mock('../../ui/nav/NavCategoryHeader', async () => {
  const reactModule = await import('react');
  return {
    NavCategoryHeader: ({ children, ...props }: { children?: React.ReactNode }) =>
      reactModule.createElement('div', props, children),
  };
});

vi.mock('../room-nav/RoomNavCategoryButton', async () => {
  const reactModule = await import('react');
  return {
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
    }) =>
      reactModule.createElement('button', { 'aria-expanded': !closed, ...props }, children, after),
  };
});

vi.mock('../room-nav/RoomNavItem', async () => {
  const reactModule = await import('react');
  return {
    RoomNavItem: ({
      room,
      linkPath,
      nameOverride,
      avatarBadge,
    }: {
      room: { roomId: string };
      linkPath: string;
      nameOverride?: string;
      avatarBadge?: (descriptionId: string) => React.ReactNode;
    }) => {
      // Keep the relevant child lifetime: a row's menu stays open until it closes or unmounts.
      const [menuOpen, setMenuOpen] = reactModule.useState(false);
      return reactModule.createElement(
        'div',
        { 'data-room-row': room.roomId, 'data-link': linkPath, 'data-name': nameOverride },
        avatarBadge?.(`badge-desc-${room.roomId}`),
        reactModule.createElement(
          'button',
          { type: 'button', onClick: () => setMenuOpen(true) },
          'More Options'
        ),
        menuOpen &&
          reactModule.createElement('div', { role: 'menu', 'data-menu-room': room.roomId })
      );
    },
  };
});

vi.mock('../../avatars/UserAvatar', async () => {
  const reactModule = await import('react');
  return {
    UserAvatar: ({ alt }: { alt?: string }) => reactModule.createElement('span', null, alt),
  };
});

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getUserId: () => '@maya:example.org' }),
}));

vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

vi.mock('../../matrix/hooks/useCapabilities', () => ({
  useCapabilities: () => ({ 'm.room_versions': { default: '11' } }),
}));

vi.mock('../../matrix/hooks/useRoomActiveRuns', () => ({
  useRoomActiveRuns: (room: Room | null) => ({
    runs: room ? (state.activeRunsByRoom.get(room.roomId) ?? []) : [],
    threads: new Set<string>(),
  }),
}));

vi.mock('./homeAgents', () => ({
  startDirectChat: (...args: unknown[]) => state.startDirectChat(...args),
  agentNameIn: (_room: unknown, userId: string) => userId,
}));

const makeRoom = (roomId: string): Room => ({ roomId }) as unknown as Room;

const makeUnreadStore = (entries: Array<[string, { total: number; highlight: number }]> = []) => {
  const store = createStore();
  store.set(roomToUnreadAtom, {
    type: 'RESET',
    unreadInfos: entries.map(([roomId, info]) => ({ roomId, ...info })),
  });
  return store;
};

let renderer: ReactTestRenderer | undefined;

const renderTree = (element: React.ReactElement) => {
  if (renderer) {
    act(() => renderer!.update(element));
  } else {
    act(() => {
      renderer = create(element);
    });
  }
  return renderer!;
};

const renderDirect = (
  props: Partial<React.ComponentProps<typeof HomeDirectSection>> = {},
  store = makeUnreadStore()
) =>
  renderTree(
    <Provider store={store}>
      <HomeDirectSection
        visibleRooms={[]}
        filtered={false}
        selectedRoomId={undefined}
        homeRoomPath={(id) => `/home/${id}`}
        notificationPreferences={new Map()}
        {...props}
      />
    </Provider>
  );

const renderAgents = (
  props: Partial<React.ComponentProps<typeof HomeAgentsSection>> = {},
  store = makeUnreadStore()
) =>
  renderTree(
    <Provider store={store}>
      <HomeAgentsSection
        visibleAgents={[]}
        filtered={false}
        selectedRoomId={undefined}
        homeRoomPath={(id) => `/home/${id}`}
        notificationPreferences={new Map()}
        {...props}
      />
    </Provider>
  );

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  state.navigate.mockReset();
  state.startDirectChat.mockReset();
  state.activeRunsByRoom.clear();
});

describe('HomeDirectSection', () => {
  it('keeps New direct message reachable when a filter matches none or a list is empty', () => {
    renderDirect({ filtered: true });
    const section = renderer!.root.findByProps({ 'data-testid': 'home-direct-section' });
    expect(section.findByType('a').props.href).toBe('/direct/create/');
    expect(
      section.findAll((node) => node.type === 'p' && node.children.includes('No results'))
    ).toHaveLength(1);
    renderDirect({ visibleRooms: [makeRoom('!dm:example.org')], filtered: true });
    expect(
      section.findAll(
        (node) => node.type === 'div' && node.props['data-room-row'] === '!dm:example.org'
      )
    ).toHaveLength(1);
  });
});

describe('HomeAgentsSection', () => {
  it('keeps room actions open for the same DM but dismisses them when another DM replaces it', () => {
    const store = makeUnreadStore();
    const first = makeRoom('!first:example.org');
    const second = makeRoom('!second:example.org');
    const show = (room: Room, lastActivityTs: number) =>
      renderAgents(
        {
          visibleAgents: [
            {
              userId: '@mindroom_dev:example.org',
              name: 'DevAgent',
              dmRoom: room,
              directRoomId: room.roomId,
              lastActivityTs,
            },
          ],
        },
        store
      );
    const view = show(first, 1000);
    const openOptions = (room: Room) => {
      const row = view.root.findByProps({ 'data-room-row': room.roomId });
      act(() => {
        row.findByType('button').props.onClick();
      });
    };
    openOptions(first);
    show(first, 2000);
    expect(view.root.findByProps({ role: 'menu' }).props['data-menu-room']).toBe(first.roomId);

    show(second, 3000);
    expect(view.root.findAllByProps({ role: 'menu' })).toHaveLength(0);
    openOptions(second);
    expect(view.root.findByProps({ role: 'menu' }).props['data-menu-room']).toBe(second.roomId);
  });

  it('shows the active-run green dot and accessible description only when the agent has an active run', () => {
    const devRoom = makeRoom('!dm-dev:example.org');
    const researcherRoom = makeRoom('!dm-researcher:example.org');
    state.activeRunsByRoom.set(devRoom.roomId, [{ agentId: '@mindroom_dev:example.org' }]);
    state.activeRunsByRoom.set(researcherRoom.roomId, [{ agentId: '@mindroom_other:example.org' }]);

    const agents: HomeSidebarAgent[] = [
      {
        userId: '@mindroom_dev:example.org',
        name: 'DevAgent',
        dmRoom: devRoom,
        directRoomId: devRoom.roomId,
        lastActivityTs: 2000,
      },
      {
        userId: '@mindroom_researcher:example.org',
        name: 'Researcher',
        dmRoom: researcherRoom,
        directRoomId: researcherRoom.roomId,
        lastActivityTs: 1000,
      },
    ];

    renderAgents({
      visibleAgents: agents,
    });

    const devRow = renderer!.root.find(
      (n) => typeof n.type === 'string' && n.props['data-room-row'] === '!dm-dev:example.org'
    );
    const researcherRow = renderer!.root.find(
      (n) => typeof n.type === 'string' && n.props['data-room-row'] === '!dm-researcher:example.org'
    );

    expect(
      devRow.findAll(
        (n) => typeof n.type === 'string' && n.props['data-agent-active-run'] === 'true'
      )
    ).toHaveLength(1);
    const devDesc = devRow.find(
      (n) => n.type === 'span' && n.props.id === 'badge-desc-!dm-dev:example.org'
    );
    expect(devDesc.props.hidden).toBe(true);
    expect(devDesc.children).toEqual(['Agent active']);

    expect(
      researcherRow.findAll(
        (n) => typeof n.type === 'string' && n.props['data-agent-active-run'] === 'true'
      )
    ).toHaveLength(0);
    const researcherDesc = researcherRow.find(
      (n) => n.type === 'span' && n.props.id === 'badge-desc-!dm-researcher:example.org'
    );
    expect(researcherDesc.props.hidden).toBe(true);
    expect(researcherDesc.children).toEqual([]);
  });

  it('guards double-clicks without disabling the button, passes default room version, navigates existing directRoomId, and shows retryable alert on error', async () => {
    let resolveChat!: (roomId: string) => void;
    let rejectChat!: (err: Error) => void;
    state.startDirectChat
      .mockReturnValueOnce(
        new Promise<string>((_resolve, reject) => {
          rejectChat = reject;
        })
      )
      .mockReturnValueOnce(
        new Promise<string>((resolve) => {
          resolveChat = resolve;
        })
      );

    renderAgents({
      visibleAgents: [
        { userId: '@mindroom_dev:example.org', name: 'DevAgent', lastActivityTs: 2000 },
        {
          userId: '@mindroom_researcher:example.org',
          name: 'Researcher',
          directRoomId: '!dm-existing:example.org',
          lastActivityTs: 1000,
        },
      ],
    });

    const getDevButton = () =>
      renderer!.root.find(
        (n) => n.type === 'button' && n.props['data-home-agent-id'] === '@mindroom_dev:example.org'
      );
    const researcherButton = renderer!.root.find(
      (n) =>
        n.type === 'button' && n.props['data-home-agent-id'] === '@mindroom_researcher:example.org'
    );

    // Existing directRoomId navigates directly without calling startDirectChat.
    act(() => {
      researcherButton.props.onClick();
    });
    expect(state.startDirectChat).not.toHaveBeenCalled();
    expect(state.navigate).toHaveBeenCalledWith('/home/!dm-existing:example.org');
    state.navigate.mockReset();

    // Double-clicking calls startDirectChat once with default room version; button stays enabled with aria-busy.
    act(() => {
      getDevButton().props.onClick();
      getDevButton().props.onClick();
    });
    expect(state.startDirectChat).toHaveBeenCalledTimes(1);
    expect(state.startDirectChat).toHaveBeenCalledWith(
      expect.anything(),
      '@mindroom_dev:example.org',
      '11'
    );
    expect(getDevButton().props.disabled).toBeUndefined();
    expect(getDevButton().props['aria-busy']).toBe(true);
    expect(
      renderer!.root.findAll(
        (n) => typeof n.type === 'string' && n.props['data-spinner'] === 'true'
      )
    ).toHaveLength(1);

    // Rejection surfaces an inline role="alert" message and clears aria-busy so user can retry.
    await act(async () => rejectChat(new Error('network')));
    expect(getDevButton().props['aria-busy']).toBeUndefined();
    const alerts = renderer!.root.findAll(
      (n) => typeof n.type === 'string' && n.props.role === 'alert'
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.children).toEqual(['Could not start a chat with DevAgent. Try again.']);

    // Retrying clears the error and navigates on success.
    act(() => {
      getDevButton().props.onClick();
    });
    expect(state.startDirectChat).toHaveBeenCalledTimes(2);
    expect(
      renderer!.root.findAll((n) => typeof n.type === 'string' && n.props.role === 'alert')
    ).toHaveLength(0);

    await act(async () => resolveChat('!dm-started:example.org'));
    expect(state.navigate).toHaveBeenCalledWith('/home/!dm-started:example.org');
    expect(
      renderer!.root.findAll(
        (n) => typeof n.type === 'string' && n.props['data-spinner'] === 'true'
      )
    ).toHaveLength(0);
  });

  it('still navigates when m.direct sync swaps HomeAgentStartRow for RoomNavItem before startDirectChat resolves', async () => {
    let resolveChat!: (roomId: string) => void;
    state.startDirectChat.mockReturnValue(
      new Promise<string>((resolve) => {
        resolveChat = resolve;
      })
    );

    const store = makeUnreadStore();
    const pendingAgent: HomeSidebarAgent = {
      userId: '@mindroom_dev:example.org',
      name: 'DevAgent',
      lastActivityTs: 2000,
    };

    renderAgents({ visibleAgents: [pendingAgent] }, store);
    const startButton = renderer!.root.find(
      (n) => n.type === 'button' && n.props['data-home-agent-id'] === '@mindroom_dev:example.org'
    );
    act(() => {
      startButton.props.onClick();
    });
    expect(state.startDirectChat).toHaveBeenCalledTimes(1);

    // Live m.direct sync arrives before startDirectChat resolves, swapping the start button for RoomNavItem.
    const liveRoom = makeRoom('!dm-synced:example.org');
    renderAgents(
      {
        visibleAgents: [{ ...pendingAgent, dmRoom: liveRoom, directRoomId: liveRoom.roomId }],
      },
      store
    );
    expect(
      renderer!.root.findAll(
        (n) => n.type === 'button' && n.props['data-home-agent-id'] === '@mindroom_dev:example.org'
      )
    ).toHaveLength(0);
    expect(
      renderer!.root.findAll(
        (n) => typeof n.type === 'string' && n.props['data-room-row'] === '!dm-synced:example.org'
      )
    ).toHaveLength(1);

    await act(async () => resolveChat('!dm-synced:example.org'));
    expect(state.navigate).toHaveBeenCalledWith('/home/!dm-synced:example.org');
  });

  it('renders all matching agents, including those with no DM', () => {
    const agents: HomeSidebarAgent[] = Array.from({ length: 8 }, (_, index) => ({
      userId: `@mindroom_a${index}:example.org`,
      name: `Agent ${index}`,
      lastActivityTs: 0,
    }));
    renderAgents({ visibleAgents: agents, filtered: true });
    expect(
      renderer!.root.findAll((node) => node.type === 'button' && node.props['data-home-agent-id'])
    ).toHaveLength(8);
  });
});
