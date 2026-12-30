// @vitest-environment jsdom
import React from 'react';
import { Provider, createStore } from 'jotai';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanvasListEntry } from '../../canvas/canvasIndexStore';
import { conversationBehindPanelAtom } from '../../navigation/conversationCover';
import { RoomSettingsPage } from '../../navigation/roomSettingsState';
import { DestinationTestProvider } from '../../navigation/test-utils/DestinationTestProvider';
import { MindroomIcon } from '../../ui/branding/MindroomIcon';
import { runShortcut } from '../../shortcuts/useShortcut';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

const {
  encryptionState,
  navigateSpy,
  openRoomSettingsSpy,
  hasMindroomAgentState,
  permissionState,
  screenSizeState,
  membersState,
  topicState,
} = vi.hoisted(() => ({
  navigateSpy: vi.fn(),
  openRoomSettingsSpy: vi.fn(),
  hasMindroomAgentState: { value: false },
  membersState: { open: false, setOpen: vi.fn() },
  encryptionState: {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
    value: undefined as unknown,
  },
  permissionState: {
    canInvite: true,
    canKick: true,
  },
  screenSizeState: {
    value: 'Desktop',
  },
  topicState: {
    value: undefined as string | undefined,
  },
}));

vi.mock('react-i18next', async (importOriginal) => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    ...(await importOriginal<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: translateFromEn }),
  };
});

vi.mock('folds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('folds')>();
  const reactModule = await import('react');

  return {
    ...actual,
    Avatar: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('div', null, children),
    Badge: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('div', null, children),
    Box: ({ children, ref }: React.PropsWithChildren & { ref?: React.Ref<HTMLDivElement> }) =>
      reactModule.createElement('div', { ref }, children),
    config: {
      ...actual.config,
      space: {
        ...actual.config.space,
        S100: '4px',
      },
    },
    Icon: ({ src }: { src: string }) => reactModule.createElement('span', { 'data-icon': src }),
    IconButton: ({
      children,
      ref,
      ...props
    }: React.ComponentPropsWithRef<'button'> & {
      children: React.ReactNode;
    }) => reactModule.createElement('button', { ref, type: 'button', ...props }, children),
    Icons: {
      ArrowLeft: 'ArrowLeft',
      CheckTwice: 'CheckTwice',
      Monitor: 'Monitor',
      Pin: 'Pin',
      Search: 'Search',
      Terminal: 'Terminal',
      User: 'User',
      VerticalDots: 'VerticalDots',
    },
    Line: () => reactModule.createElement('hr'),
    Menu: ({ children, ref }: React.PropsWithChildren & { ref?: React.Ref<HTMLDivElement> }) =>
      reactModule.createElement('div', { ref }, children),
    MenuItem: ({
      before,
      children,
      after,
      onClick,
    }: {
      before?: React.ReactNode;
      children: React.ReactNode;
      after?: React.ReactNode;
      onClick?: () => void;
    }) => reactModule.createElement('button', { type: 'button', onClick }, before, children, after),
    Overlay: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('div', null, children),
    OverlayBackdrop: () => reactModule.createElement('div'),
    OverlayCenter: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('div', null, children),
    PopOut: ({ anchor, content }: { anchor?: unknown; content: React.ReactNode }) =>
      anchor ? content : null,
    Spinner: () => reactModule.createElement('div'),
    Text: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('span', null, children),
    toRem: (value: number) => `${value}rem`,
    Tooltip: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('div', null, children),
    TooltipProvider: ({
      children,
    }: {
      children: (triggerRef: React.Ref<HTMLButtonElement>) => React.ReactNode;
    }) =>
      reactModule.createElement(
        reactModule.Fragment,
        null,
        children(() => undefined)
      ),
  };
});

vi.mock('focus-trap-react', async () => {
  const reactModule = await import('react');
  return {
    FocusTrap: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement(reactModule.Fragment, null, children),
  };
});

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigateSpy,
}));

vi.mock('../../ui/page/Page', () => ({
  PageHeader: ({ children, ref }: React.PropsWithChildren & { ref?: React.Ref<HTMLElement> }) =>
    React.createElement('header', { ref }, children),
}));

vi.mock('../../ui/styles/ContainerColor.css', () => ({
  ContainerColor: () => 'ContainerColor',
}));

vi.mock('../../avatars/RoomAvatar', () => ({
  RoomAvatar: () => React.createElement('div'),
  RoomIcon: () => React.createElement('div'),
}));

vi.mock('../RoomTopicViewer', () => ({
  RoomTopicViewer: () => React.createElement('div'),
}));

vi.mock('../../rooms/LeaveRoomPrompt', () => ({
  LeaveRoomPrompt: () => React.createElement('div'),
}));

vi.mock('../../members/invite/InviteUserPrompt', () => ({
  InviteUserPrompt: () => React.createElement('div'),
}));

vi.mock('../../matrix/hooks/useStateEvent', () => ({
  useStateEvent: () => encryptionState.value,
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getHomeserverUrl: () => 'https://example.org',
    getSafeUserId: () => '@user:example.org',
  }),
}));
vi.mock('../../matrix/hooks/useRoomMembers', () => ({
  useRoomMembers: () => [],
}));

vi.mock('../../matrix/hooks/useRoom', () => ({
  useRoom: () => ({
    roomId: '!room:example.org',
    name: 'Room',
    getJoinRule: () => undefined,
    isSpaceRoom: () => false,
  }),
  useIsDirectRoom: () => false,
}));

vi.mock('../../members/useMembersDrawer', () => ({
  useMembersDrawer: () => [membersState.open, membersState.setOpen],
}));

vi.mock('../../matrix/hooks/useSpace', () => ({
  useSpaceOptionally: () => undefined,
}));

vi.mock('../../matrix/matrix', () => ({
  getCanonicalAliasOrRoomId: () => '!room:example.org',
  isRoomAlias: () => false,
  mxcUrlToHttp: () => undefined,
}));

vi.mock('../RoomViewHeader.css', () => ({
  HeaderActionButton: 'HeaderActionButton',
  HeaderTopic: 'HeaderTopic',
}));

vi.mock('../RoomViewHeaderLayout.css', () => ({
  Header: 'Header',
  Topic: 'Topic',
  CallGroup: 'CallGroup',
}));

vi.mock('../../ui/RoomDialogOverlay.css', () => ({
  Trigger: 'Trigger',
  Count: 'Count',
}));

// The schedules browser tests exercise the dialog and its mention/profile UI.
vi.mock('../../schedules/RoomSchedulesDialog', () => ({
  RoomSchedulesDialog: () => null,
}));

vi.mock(
  '../../triggers/useRoomTriggers',
  () => import('../../triggers/useRoomTriggers.test.shared')
);
vi.mock('../../triggers/RoomTriggersDialog', () => ({
  RoomTriggersDialog: () => null,
}));

vi.mock('../../matrix/hooks/useStateEvents', () => ({
  useStateEvents: () => [],
}));

vi.mock('../../notifications/MarkRoomReadMenuItem', () => ({
  MarkRoomReadMenuItem: () => null,
}));

vi.mock('../../rooms/archive/ArchiveRoomMenuItem', () => ({
  ArchiveRoomMenuItem: () => null,
}));

vi.mock('../../canvas/CanvasHeaderButton', () => ({
  CanvasHeaderButton: (props: Record<string, unknown>) =>
    React.createElement('mock-canvas-header-button', props),
  CanvasMenu: () => null,
}));

vi.mock('../../navigation/useRoomViewMode', () => ({
  invalidateRoomMindroomAgent: () => undefined,
  useRoomHasMindroomAgent: () => hasMindroomAgentState.value,
  useRoomViewMode: () => ({ availableViewModes: [], setViewMode: vi.fn(), viewMode: 'threaded' }),
}));

vi.mock('../../matrix/state/useUnread', () => ({
  useRoomUnread: () => false,
}));

vi.mock('../../matrix/hooks/usePowerLevels', () => ({
  usePowerLevels: () => ({}),
  usePowerLevelsContext: () => ({}),
}));

vi.mock('../../notifications/readReceipts', () => ({
  markRoomAndThreadsAsRead: vi.fn(),
}));

vi.mock('../../matrix/state/roomToUnread', () => ({
  roomToUnreadAtom: {},
}));

vi.mock('../../lib/dom', () => ({
  copyToClipboard: vi.fn(),
}));

vi.mock('../../matrix/hooks/useRoomMeta', () => ({
  useRoomAvatar: () => undefined,
  useRoomName: () => 'General',
  useRoomTopic: () => topicState.value,
}));

vi.mock('../../lib/hooks/useScreenSize', () => ({
  ScreenSize: {
    Desktop: 'Desktop',
    Tablet: 'Tablet',
    Mobile: 'Mobile',
  },
  useScreenSizeContext: () => screenSizeState.value,
}));

vi.mock('../../lib/keyboard', () => ({
  stopPropagation: vi.fn(),
}));

vi.mock('../../matrix/matrix-to', () => ({
  getMatrixToRoom: () => 'matrix.to/#/!room:example.org',
}));

vi.mock('../../matrix/via-servers', () => ({
  getViaServers: () => [],
}));

vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

vi.mock('../../event-store/threads/useThreadPinning', () => ({
  usePinnedEventIds: () => [],
}));

vi.mock('../../messages/pins/RoomPinMenu', () => ({
  RoomPinMenu: () => React.createElement('div'),
}));

vi.mock('../../navigation/useRoomSettingsState', () => ({
  useOpenRoomSettings: () => openRoomSettingsSpy,
}));

vi.mock('../../notifications/RoomNotificationSwitcher', () => ({
  RoomNotificationModeSwitcher: ({
    children,
  }: {
    children: (handleOpen: () => void, opened: boolean, changing: boolean) => React.ReactNode;
  }) => React.createElement(React.Fragment, null, children(vi.fn(), false, false)),
}));

vi.mock('../../matrix/hooks/useRoomsNotificationPreferences', () => ({
  getRoomNotificationMode: () => 'all_messages',
  getRoomNotificationModeIcon: () => 'Notification',
  useRoomsNotificationPreferencesContext: () => ({}),
}));

vi.mock('../../timeline/jump-to-time/JumpToTime', () => ({
  JumpToTime: () => React.createElement('div'),
}));

vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: vi.fn(),
    navigateRoomThread: vi.fn(),
  }),
}));

vi.mock('../../matrix/hooks/useRoomCreators', () => ({
  useRoomCreators: () => new Set<string>(),
}));

vi.mock('../../matrix/hooks/useRoomPermissions', () => ({
  useRoomPermissions: () => ({
    action: (action: string) =>
      action === 'invite' ? permissionState.canInvite : permissionState.canKick,
    event: () => false,
    stateEvent: () => false,
  }),
}));

const renderHeader = async (
  joinRequestCount = 0,
  headerProps: {
    hasMindroomAgents?: boolean;
    computerAvailable?: boolean;
    computerOpen?: boolean;
    computerShown?: boolean;
    onComputerToggle?: () => void;
    shownPanel?: string;
    onPanelToggle?: (id: string) => void;
    canvases?: CanvasListEntry[];
    openCanvasId?: string;
    onCanvasOpen?: (canvasId: string) => void;
    onCanvasClose?: () => void;
    threadId?: string;
  } = {}
) => {
  const store = createStore();
  const { RoomViewHeader } = await import('../RoomViewHeader');
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(
      React.createElement(
        Provider,
        { store },
        React.createElement(
          DestinationTestProvider,
          { navigate: navigateSpy },
          React.createElement(RoomViewHeader, {
            hasMindroomAgents: true,
            joinRequestCount,
            ...headerProps,
          })
        )
      )
    );
  });

  return { renderer, store };
};

const textOf = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === 'string' ? child : textOf(child))).join('');

const moreOptionsClick = {
  currentTarget: {
    isConnected: true,
    getClientRects: () => [new DOMRect()],
    getBoundingClientRect: () => new DOMRect(),
  },
};

/** Opens the room menu from the header's More Options button. */
const openRoomMenu = (renderer: ReturnType<typeof create>) =>
  act(async () =>
    renderer.root.findByProps({ 'aria-label': 'More Options' }).props.onClick(moreOptionsClick)
  );

/** The room menu's entries (buttons without a label of their own) whose text is `text`. */
const findMenuEntries = (renderer: ReturnType<typeof create>, text: string) =>
  renderer.root.findAll(
    (node) => node.type === 'button' && !node.props['aria-label'] && textOf(node) === text
  );

/**
 * The control that shows Members: the header button, or on phones the room menu's entry, which
 * the menu opens first.
 */
const membersControl = async (renderer: ReturnType<typeof create>, label: string) => {
  if (screenSizeState.value !== 'Mobile') return renderer.root.findByProps({ 'aria-label': label });
  await openRoomMenu(renderer);
  const [entry] = findMenuEntries(renderer, label);
  if (!entry) throw new Error(`No room menu entry ${label}`);
  return entry;
};

afterEach(() => {
  membersState.open = false;
  membersState.setOpen.mockClear();
  openRoomSettingsSpy.mockClear();
  hasMindroomAgentState.value = false;
  encryptionState.value = undefined;
  screenSizeState.value = 'Desktop';
  topicState.value = undefined;
  permissionState.canInvite = true;
  permissionState.canKick = true;
});

importBeforeTests(() => import('../RoomViewHeader'));

describe('RoomViewHeader', () => {
  it('shows MindRoom Settings only in the room menu for agent rooms (not as a header button)', async () => {
    hasMindroomAgentState.value = true;
    const { renderer } = await renderHeader(0, { hasMindroomAgents: true });
    expect(renderer.root.findAllByProps({ 'aria-label': 'MindRoom Settings' })).toHaveLength(0);
    await openRoomMenu(renderer);
    const desktopEntries = findMenuEntries(renderer, 'MindRoom Settings');
    expect(desktopEntries).toHaveLength(1);
    const [desktopEntry] = desktopEntries;
    if (!desktopEntry) throw new Error('Expected MindRoom Settings menu entry');
    expect(desktopEntry.findByProps({ 'data-icon': MindroomIcon })).toBeTruthy();
    act(() => {
      desktopEntry.props.onClick();
    });
    expect(openRoomSettingsSpy).toHaveBeenCalledWith(
      '!room:example.org',
      RoomSettingsPage.MindroomPage
    );
    act(() => renderer.unmount());

    // Hidden without agents.
    hasMindroomAgentState.value = false;
    const noAgents = await renderHeader(0, { hasMindroomAgents: false });
    expect(
      noAgents.renderer.root.findAllByProps({ 'aria-label': 'MindRoom Settings' })
    ).toHaveLength(0);
    await openRoomMenu(noAgents.renderer);
    expect(findMenuEntries(noAgents.renderer, 'MindRoom Settings')).toHaveLength(0);
    act(() => noAgents.renderer.unmount());

    // On mobile: not in the header row, and once in the room menu.
    screenSizeState.value = 'Mobile';
    hasMindroomAgentState.value = true;
    const mobile = await renderHeader(0, { hasMindroomAgents: true });
    expect(mobile.renderer.root.findAllByProps({ 'aria-label': 'MindRoom Settings' })).toHaveLength(
      0
    );
    await openRoomMenu(mobile.renderer);
    expect(findMenuEntries(mobile.renderer, 'MindRoom Settings')).toHaveLength(1);
    act(() => mobile.renderer.unmount());
  });

  it('hides schedules without agents', async () => {
    const { renderer } = await renderHeader(0, { hasMindroomAgents: false });
    expect(renderer.root.findAllByProps({ 'aria-label': 'Scheduled tasks (0)' })).toHaveLength(0);
    act(() => renderer.unmount());
  });

  it('keeps schedules accessible on phones, in the room menu', async () => {
    screenSizeState.value = 'Mobile';
    const { renderer } = await renderHeader();
    expect(renderer.root.findAllByProps({ 'aria-label': 'Scheduled tasks (0)' })).toHaveLength(0);
    await openRoomMenu(renderer);
    expect(findMenuEntries(renderer, 'Scheduled tasks (0)')).toHaveLength(1);
    act(() => renderer.unmount());
  });

  it("keeps optional actions in a phone's room menu until the header has a measured width", async () => {
    screenSizeState.value = 'Mobile';
    const { renderer } = await renderHeader(0, {
      canvases: [
        {
          canvasId: '$canvas',
          roomId: '!room:example.org',
          threadId: '$thread',
          agentUserId: '@mindroom_helper:example.org',
          title: 'Plans',
          createdTs: 1,
          revisionId: '$canvas',
          updatedTs: 1,
          shared: false,
        },
      ],
      onCanvasOpen: vi.fn(),
      onCanvasClose: vi.fn(),
    });
    const labelled = renderer.root
      .findAll((node) => node.type === 'button' && !!node.props['aria-label'])
      .map((node) => node.props['aria-label'] as string);
    expect(labelled).toEqual(['More Options']);
    expect(renderer.root.findAllByType('mock-canvas-header-button' as never)).toHaveLength(0);

    await openRoomMenu(renderer);
    for (const entry of ['Scheduled tasks (0)', 'Show Canvas', 'Show Members']) {
      expect(findMenuEntries(renderer, entry), entry).toHaveLength(1);
    }
    act(() => renderer.unmount());
  });

  it.each([
    { screen: 'Desktop', shown: true },
    { screen: 'Tablet', shown: true },
    { screen: 'Mobile', shown: false },
  ])('shows the topic under the name on $screen: $shown', async ({ screen, shown }) => {
    screenSizeState.value = screen;
    topicState.value = 'Weekly plans and notes';
    const { renderer } = await renderHeader();
    const topicButtons = renderer.root.findAll(
      (node) => node.type === 'button' && textOf(node) === 'Weekly plans and notes'
    );
    expect(topicButtons).toHaveLength(shown ? 1 : 0);
    act(() => renderer.unmount());
  });

  it.each(
    ['Desktop', 'Tablet', 'Mobile'].flatMap((screen) =>
      [false, true].map((storedOpen) => ({ screen, storedOpen }))
    )
  )(
    'opens Members over Computer on $screen with stored visibility $storedOpen',
    async ({ screen, storedOpen }) => {
      screenSizeState.value = screen;
      membersState.open = storedOpen;
      const onComputerToggle = vi.fn();
      const onPanelToggle = vi.fn();
      const { renderer } = await renderHeader(0, {
        computerAvailable: true,
        computerOpen: true,
        onComputerToggle,
        shownPanel: 'computer',
        onPanelToggle,
      });
      const button = await membersControl(renderer, 'Show Members');
      await act(async () => button.props.onClick({ currentTarget: {} }));
      expect(onPanelToggle).toHaveBeenCalledWith('members');
      act(() => renderer.unmount());
    }
  );

  it('toggles Members from its shortcut, but not while a side panel hides the conversation', async () => {
    const onPanelToggle = vi.fn();
    let rendered: Awaited<ReturnType<typeof renderHeader>> | undefined;
    await act(async () => {
      rendered = await renderHeader(0, { onPanelToggle });
    });
    const { renderer, store } = rendered!;
    const press = () => runShortcut('members', {} as KeyboardEvent);

    act(() => store.set(conversationBehindPanelAtom, true));
    press();
    expect(onPanelToggle).not.toHaveBeenCalled();

    act(() => store.set(conversationBehindPanelAtom, false));
    expect(press()).toBe(true);
    expect(onPanelToggle).toHaveBeenCalledWith('members');
    act(() => renderer.unmount());
  });

  it.each(
    ['Desktop', 'Tablet'].flatMap((screen) =>
      [false, true].map((storedOpen) => ({ screen, storedOpen }))
    )
  )(
    'replaces an open canvas with Members in one click on $screen with stored visibility $storedOpen',
    async ({ screen, storedOpen }) => {
      screenSizeState.value = screen;
      membersState.open = storedOpen;
      const onPanelToggle = vi.fn();
      const { renderer } = await renderHeader(0, { shownPanel: 'canvas', onPanelToggle });
      const button = renderer.root.findByProps({ 'aria-label': 'Show Members' });
      await act(async () => button.props.onClick({ currentTarget: {} }));
      expect(onPanelToggle).toHaveBeenCalledWith('members');
      act(() => renderer.unmount());
    }
  );

  it.each(['Desktop', 'Tablet', 'Mobile'])(
    'leaves the command palette to the sidebar and shortcut on %s',
    async (screen) => {
      screenSizeState.value = screen;
      const { renderer } = await renderHeader();

      expect(renderer.root.findAllByProps({ 'aria-label': 'Open command palette' })).toHaveLength(
        0
      );
      expect(
        renderer.root.findAll((node) => node.props?.['data-icon'] === 'Terminal')
      ).toHaveLength(0);
      act(() => renderer.unmount());
    }
  );

  it.each([
    { label: 'an unencrypted room', encrypted: false, offered: true },
    { label: 'an encrypted room', encrypted: true, offered: false },
  ])(
    'offers message search in the room menu, not the top bar, for $label',
    async ({ encrypted, offered }) => {
      if (encrypted) encryptionState.value = {};
      const { renderer } = await renderHeader(0, {});
      const findIcons = (icon: string) =>
        renderer.root.findAll((node) => node.props?.['data-icon'] === icon);
      const findMessageSearch = () =>
        renderer.root.findAll(
          (node) => node.type === 'button' && textOf(node).includes('Message Search')
        );

      expect(findIcons('Search')).toHaveLength(0);
      await openRoomMenu(renderer);

      expect(
        renderer.root.findAll((node) => node.type === 'button' && textOf(node) === 'Leave Room')
      ).toHaveLength(1);
      // An encrypted room keeps the entry in its place, disabled, with the reason.
      expect(findMessageSearch()).toHaveLength(1);
      const search = findMessageSearch()[0]!;
      expect(textOf(search).includes('Not available in encrypted rooms')).toBe(!offered);
      expect(search.props.onClick === undefined).toBe(!offered);
      if (offered) {
        navigateSpy.mockClear();
        await act(async () => search.props.onClick());
        expect(navigateSpy).toHaveBeenCalledWith(
          `/home/search/?${new URLSearchParams({ rooms: '!room:example.org' })}`
        );
      }
      act(() => renderer.unmount());
    }
  );

  it.each(['Desktop', 'Tablet'])(
    'shows pending join requests on the %s Members button only to moderators',
    async (screenSize) => {
      screenSizeState.value = screenSize;
      const { renderer } = await renderHeader(2);

      expect(
        renderer.root.findByProps({
          'aria-label': 'Show Members, 2 pending join requests',
        })
      ).toBeDefined();
      expect(renderer.root.findAllByProps({ children: 2 }).length).toBeGreaterThan(0);

      permissionState.canInvite = false;
      permissionState.canKick = false;
      const { renderer: unauthorizedRenderer } = await renderHeader(2);

      expect(
        unauthorizedRenderer.root.findAllByProps({
          'aria-label': 'Show Members, 2 pending join requests',
        })
      ).toHaveLength(0);
      expect(
        unauthorizedRenderer.root.findByProps({
          'aria-label': 'Show Members',
        })
      ).toBeDefined();
    }
  );

  it('shows pending join requests on phones in the room menu, with a dot on its button', async () => {
    screenSizeState.value = 'Mobile';
    const dots = (renderer: ReturnType<typeof create>) =>
      renderer.root.findAll((node) => node.props['data-room-menu-dot'] === '');
    const { renderer } = await renderHeader(2);
    expect(dots(renderer).length).toBeGreaterThan(0);
    await openRoomMenu(renderer);
    expect(findMenuEntries(renderer, 'Show Members, 2 pending join requests')).toHaveLength(1);
    act(() => renderer.unmount());

    permissionState.canInvite = false;
    permissionState.canKick = false;
    const { renderer: unauthorized } = await renderHeader(2);
    expect(dots(unauthorized)).toHaveLength(0);
    await openRoomMenu(unauthorized);
    expect(findMenuEntries(unauthorized, 'Show Members')).toHaveLength(1);
    act(() => unauthorized.unmount());
  });

  describe('canvas entry point', () => {
    const listed: CanvasListEntry[] = [
      {
        canvasId: '$canvas',
        roomId: '!room:example.org',
        threadId: '$thread',
        agentUserId: '@mindroom_helper:example.org',
        title: 'Plans',
        createdTs: 1,
        revisionId: '$canvas',
        updatedTs: 1,
        shared: false,
      },
    ];
    const findCanvasButtons = (renderer: ReturnType<typeof create>) =>
      renderer.root.findAllByType('mock-canvas-header-button' as never);

    it('renders the Canvas button with the conversation’s canvases and its handlers', async () => {
      const onCanvasOpen = vi.fn();
      const onCanvasClose = vi.fn();
      const { renderer } = await renderHeader(0, {
        canvases: listed,
        openCanvasId: '$canvas',
        onCanvasOpen,
        onCanvasClose,
      });

      const buttons = findCanvasButtons(renderer);
      expect(buttons).toHaveLength(1);
      expect(buttons[0]!.props).toEqual({
        canvases: listed,
        openCanvasId: '$canvas',
        onOpen: onCanvasOpen,
        onClose: onCanvasClose,
        chooser: { open: false, onOpen: expect.any(Function) },
      });
      act(() => renderer.unmount());
    });

    it.each([
      { name: 'there are no canvases', canvases: undefined, open: vi.fn(), close: vi.fn() },
      { name: 'it cannot open one', canvases: listed, open: undefined, close: vi.fn() },
      { name: 'it cannot close one', canvases: listed, open: vi.fn(), close: undefined },
    ])('renders no Canvas button when $name', async ({ canvases, open, close }) => {
      const { renderer } = await renderHeader(0, {
        canvases,
        onCanvasOpen: open,
        onCanvasClose: close,
      });

      expect(findCanvasButtons(renderer)).toHaveLength(0);
      act(() => renderer.unmount());
    });
  });

  describe('computer entry points', () => {
    const findButton = (renderer: ReturnType<typeof create>, label: string) =>
      renderer.root.findAll((node) => node.type === 'button' && node.props['aria-label'] === label);
    const findMenuItem = (renderer: ReturnType<typeof create>) =>
      renderer.root.findAll(
        (node) =>
          node.type === 'button' &&
          !node.props['aria-label'] &&
          ['Show Computer', 'Hide Computer'].includes(textOf(node))
      );
    const base = { available: true, open: false, shown: false, toggle: true };
    it.each([
      { name: 'was never shown', ...base, entry: 'menu' },
      { name: 'was shown', ...base, shown: true, entry: 'button' },
      { name: 'is open', ...base, open: true, entry: 'button' },
      { name: 'is open and was shown', ...base, open: true, shown: true, entry: 'button' },
      { name: 'is unavailable', ...base, available: false, entry: 'none' },
      {
        name: 'is unavailable but was shown',
        ...base,
        available: false,
        shown: true,
        entry: 'none',
      },
      { name: 'cannot be toggled', ...base, shown: true, toggle: false, entry: 'none' },
    ])(
      'offers the computer through the $entry when it $name',
      async ({ available, open, shown, toggle, entry }) => {
        const { renderer } = await renderHeader(0, {
          computerAvailable: available,
          computerOpen: open,
          computerShown: shown,
          onComputerToggle: toggle ? vi.fn() : undefined,
        });
        await openRoomMenu(renderer);

        const button = [
          ...findButton(renderer, 'Show Computer'),
          ...findButton(renderer, 'Hide Computer'),
        ];
        expect(button).toHaveLength(entry === 'button' ? 1 : 0);
        expect(findMenuItem(renderer)).toHaveLength(entry === 'none' ? 0 : 1);
        act(() => renderer.unmount());
      }
    );

    it.each([
      { screen: 'Desktop', shown: true, open: false },
      { screen: 'Tablet', shown: true, open: false },
      { screen: 'Tablet', shown: false, open: true },
    ])(
      'keeps the header button on $screen (shown $shown, open $open)',
      async ({ screen, shown, open }) => {
        screenSizeState.value = screen;
        const { renderer } = await renderHeader(0, {
          computerAvailable: true,
          computerShown: shown,
          computerOpen: open,
          onComputerToggle: vi.fn(),
        });

        expect([
          ...findButton(renderer, 'Show Computer'),
          ...findButton(renderer, 'Hide Computer'),
        ]).toHaveLength(1);
        act(() => renderer.unmount());
      }
    );

    // A phone's header holds only the name, the call buttons and More.
    it.each([
      { name: 'was shown', shown: true, open: false },
      { name: 'is open', shown: false, open: true },
      { name: 'was never shown', shown: false, open: false },
    ])('offers the computer only through the room menu on phones when it $name', async (state) => {
      screenSizeState.value = 'Mobile';
      const { renderer } = await renderHeader(0, {
        computerAvailable: true,
        computerShown: state.shown,
        computerOpen: state.open,
        onComputerToggle: vi.fn(),
      });
      await openRoomMenu(renderer);

      expect(findButton(renderer, 'Show Computer')).toHaveLength(0);
      expect(findButton(renderer, 'Hide Computer')).toHaveLength(0);
      // The entry is named after whether the computer shows, as the button is.
      const entry = state.open ? 'Hide Computer' : 'Show Computer';
      expect(findMenuEntries(renderer, entry)).toHaveLength(1);
      act(() => renderer.unmount());
    });

    it('does not offer the computer on phones when it is unavailable', async () => {
      screenSizeState.value = 'Mobile';
      const { renderer } = await renderHeader(0, {
        computerAvailable: false,
        computerShown: true,
        onComputerToggle: vi.fn(),
      });
      await openRoomMenu(renderer);

      expect(findButton(renderer, 'Show Computer')).toHaveLength(0);
      expect(findMenuItem(renderer)).toHaveLength(0);
      act(() => renderer.unmount());
    });

    it('opens the computer from the room menu and closes the menu', async () => {
      const onComputerToggle = vi.fn();
      const { renderer } = await renderHeader(0, {
        computerAvailable: true,
        onComputerToggle,
      });
      await openRoomMenu(renderer);
      const leaveRoom = () =>
        renderer.root.findAll((node) => node.type === 'button' && textOf(node) === 'Leave Room');
      expect(leaveRoom()).toHaveLength(1);

      await act(async () => findMenuItem(renderer)[0]!.props.onClick());

      expect(onComputerToggle).toHaveBeenCalledOnce();
      expect(leaveRoom()).toHaveLength(0);
      act(() => renderer.unmount());
    });
  });
});
