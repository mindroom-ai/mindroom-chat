// @vitest-environment jsdom
import React from 'react';
import { Provider, createStore } from 'jotai';
import { act as domAct, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { destinationVisitState, useHistoryStackRecorder } from '../routes/historyStack';
import { PhoneBackButton } from '../ui/page/PhoneBackButton';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeCallAtom, callPanelRoomAtom, type ActiveCall } from '../calls/callStore';
import type { CallState } from '../calls/RoomCall';
import { focusHandOffAtom } from '../calls/window/callWindowState';
import { commandPaletteOpenAtom } from '../command-palette/commandPaletteState';
import { phoneNavDrawerOpenAtom, phonePageElementAtom } from '../navigation/phoneNavDrawer';
import { runShortcut } from '../shortcuts/useShortcut';
import { PhoneNavDrawer } from './PhoneNavDrawer';
import { PhoneTopBar } from './PhoneTopBar';

const unread = vi.hoisted(() => ({
  value: undefined as undefined | { total: number; highlight: number },
}));
const activity = vi.hoisted(() => ({ badge: { count: 0, needsYou: false } }));
const railButtons = vi.hoisted(() => ({ help: true }));
const navigation = vi.hoisted(() => ({
  selected: undefined as string | undefined,
  search: '',
  navigateRoom: vi.fn(),
  navigateRoomThread: vi.fn(),
}));

vi.mock('../navigation/useSelectedRoom', () => ({ useSelectedRoom: () => navigation.selected }));
vi.mock('../navigation/useRoomNavigate', () => ({ useRoomNavigate: () => navigation }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getRoom: (id: string) => (id === HOME ? { name: 'Studio' } : null) }),
}));
vi.mock('../matrix/hooks/useRoomMeta', () => ({
  useRoomName: (room: { name: string }) => room.name,
}));

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});
vi.mock('../lib/user-agent', () => ({ isMacOS: () => false, isIOS: () => false }));
vi.mock('../matrix/state/useUnread', () => ({ useRoomsUnread: () => unread.value }));
vi.mock('../settings/railButtons', () => ({ useRailButtons: () => railButtons }));
vi.mock('./rail/HelpTab', () => ({
  HelpTab: ({ inTopBar }: { inTopBar?: boolean }) =>
    React.createElement('button', { 'data-help': inTopBar }),
}));
vi.mock('./rail/SettingsTab', () => ({
  SettingsTab: ({ inTopBar }: { inTopBar?: boolean }) =>
    React.createElement('button', { 'data-account': inTopBar }),
}));
vi.mock('../activity/useActivityRows', () => ({ useActivityBadge: () => activity.badge }));
vi.mock('../activity/ActivitySheet', () => ({
  ActivitySheet: () => React.createElement('section', { 'data-activity-sheet': true }),
}));
vi.mock('../activity/ActivityBadge', () => ({
  ActivityBadge: ({ count }: { count: number }) => React.createElement('b', null, String(count)),
}));
vi.mock('../ui/sidebar/PhoneTopBar.css', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ui/sidebar/PhoneTopBar.css')>()),
  PhoneTopBar: 'bar',
  PhoneChrome: 'chrome',
  ReturnToCallRow: 'call-row',
  ReturnToCallButton: 'call-button',
  MenuButtonFrame: 'menu',
  UnreadDot: 'dot',
  SearchField: 'search',
  BarControl: 'control',
  BellFrame: 'bell',
  BellBadge: 'bell-badge',
}));
vi.mock('../ui/IconTooltip', () => ({
  IconTooltip: ({ children }: { children: (ref: () => void) => React.ReactNode }) =>
    children(() => undefined),
}));
vi.mock('../ui/SearchField.css', () => ({
  SearchField: 'field',
  SearchPlaceholder: 'placeholder',
  ShortcutHint: 'shortcut-hint',
}));
vi.mock('folds', async (importOriginal) => {
  const reactModule = await import('react');
  const element =
    (tag: string) =>
    ({ as, children, ...rest }: { as?: string; children?: React.ReactNode }) =>
      reactModule.createElement(as ?? tag, rest, children);
  return {
    ...(await importOriginal<typeof import('folds')>()),
    Badge: element('span'),
    Button: element('button'),
    Icon: element('i'),
    IconButton: element('button'),
    Icons: {
      Search: 'Search',
      Bell: 'Bell',
      Phone: 'Phone',
      MicMute: 'MicMute',
      ChevronLeft: 'ChevronLeft',
      Cross: 'Cross',
    },
    Text: ({ children }: { children?: React.ReactNode }) =>
      reactModule.createElement('span', null, children),
  };
});

const textOf = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === 'string' ? child : textOf(child))).join('');

const renders: ReactTestRenderer[] = [];
afterEach(() => {
  cleanup();
  act(() => renders.splice(0).forEach((renderer) => renderer.unmount()));
  navigation.selected = undefined;
  documentButton.ownerDocument.activeElement = null;
  navigation.search = '';
  unread.value = undefined;
  activity.badge = { count: 0, needsYou: false };
  railButtons.help = true;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const renderBar = (store = createStore()) => {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <Provider store={store}>
        <MemoryRouter initialEntries={[`/home/${navigation.search}`]}>
          <DestinationTestProvider>
            <PhoneTopBar />
          </DestinationTestProvider>
        </MemoryRouter>
      </Provider>
    );
  });
  renders.push(renderer);
  // By its label, or by its text, as the search field is named.
  const buttons = (name: string) =>
    renderer.root.findAll(
      (node) =>
        node.type === 'button' &&
        (node.props['aria-label'] === name ||
          (!node.props['aria-label'] && textOf(node).startsWith(name)))
    );
  const button = (name: string) => {
    const matches = buttons(name);
    expect(matches).toHaveLength(1);
    return matches[0]!;
  };
  return { store, renderer, button, buttons };
};

describe('PhoneTopBar', () => {
  it('shows a search field that names the shortcut and opens the palette', () => {
    const { store, button } = renderBar();
    const search = button('Find anything');
    expect(textOf(search)).toContain('Ctrl + K');
    expect(search.findByType('kbd').props.dir).toBe('ltr');
    expect(search.props['aria-keyshortcuts']).toBe('Control+K');
    act(() => {
      search.props.onClick();
    });
    expect(store.get(commandPaletteOpenAtom)).toBe('all');
  });

  it('leaves Find anything to the custom titlebar in the narrow desktop layout', () => {
    vi.stubGlobal('window', { mindroomDesktop: { customTitlebar: true } });
    const { buttons } = renderBar();
    expect(buttons('Find anything')).toHaveLength(0);
    expect(buttons('Navigation')).toHaveLength(1);
  });

  it('opens and closes the drawer with the menu button', () => {
    const { store, button } = renderBar();
    act(() => {
      button('Navigation').props.onClick();
    });
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
    const close = button('Navigation');
    expect(close.props['aria-expanded']).toBe(true);
    expect(close.props['aria-controls']).toBe('phone-nav-drawer');
    act(() => {
      close.props.onClick();
    });
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
  });

  it('marks unread messages on the menu button, as a mention when one is', () => {
    unread.value = undefined;
    expect(
      renderBar().renderer.root.findAll(
        (node) => node.type === 'span' && 'data-highlight' in node.props
      )
    ).toHaveLength(0);
    // A room with unread messages but nothing that notifies still shows the dot.
    unread.value = { total: 0, highlight: 0 };
    expect(
      renderBar().renderer.root.findAll(
        (node) => node.type === 'span' && 'data-highlight' in node.props
      )
    ).toHaveLength(1);
    unread.value = { total: 3, highlight: 1 };
    const [dot] = renderBar().renderer.root.findAll(
      (node) => node.type === 'span' && 'data-highlight' in node.props
    );
    expect(dot?.props['data-highlight']).toBe(true);
  });

  it('opens Activity as a sheet from the bell, which counts the unread rows', () => {
    activity.badge = { count: 2, needsYou: false };
    const { renderer, button } = renderBar();
    const bell = button('Activity, 2 unread');
    expect(bell.props['aria-expanded']).toBe(false);
    expect(
      renderer.root.findAll((node) => node.props['data-activity-sheet'] === true)
    ).toHaveLength(0);
    act(() => {
      bell.props.onClick();
    });
    expect(
      renderer.root.findAll((node) => node.props['data-activity-sheet'] === true)
    ).toHaveLength(1);
    activity.badge = { count: 0, needsYou: false };
  });

  it('puts help and the account at the end of the bar', () => {
    const { renderer } = renderBar();
    expect(renderer.root.find((node) => node.props['data-help'] === true)).toBeTruthy();
    expect(renderer.root.find((node) => node.props['data-account'] === true)).toBeTruthy();
  });

  it('hides help when Help & guides is turned off in Sidebar settings', () => {
    railButtons.help = false;
    const { renderer } = renderBar();
    expect(renderer.root.findAll((node) => node.props['data-help'] === true)).toHaveLength(0);
    expect(renderer.root.find((node) => node.props['data-account'] === true)).toBeTruthy();
  });
});

const HOME = '!studio:example.org';
const ELSEWHERE = '!workshop:example.org';
const RETURN = 'Return to the call in Studio';

const callStore = ({
  selected = ELSEWHERE,
  panel = HOME,
  phase = 'connected',
  agent = false,
  microphone = false,
  speaking = false,
}: {
  selected?: string;
  panel?: string | null;
  phase?: CallState['phase'];
  agent?: boolean;
  microphone?: boolean;
  speaking?: boolean;
} = {}) => {
  navigation.selected = selected;
  const state = { phase, microphone, participants: [{ speaking }] };
  const active = {
    kind: agent ? 'agent' : 'room',
    origin: agent ? { roomId: HOME, threadId: '$planning' } : undefined,
    call: {
      room: agent
        ? { roomId: '!agent:example.org', name: 'Agent Media Room' }
        : { roomId: HOME, name: 'Studio' },
      subscribe: () => () => undefined,
      getState: () => state,
    },
  } as unknown as ActiveCall;
  const store = createStore();
  store.set(activeCallAtom, active);
  store.set(callPanelRoomAtom, panel ?? undefined);
  return store;
};

const documentButton = {
  ownerDocument: {
    activeElement: null as unknown,
    getElementById: () => null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  },
  focus: () => {
    documentButton.ownerDocument.activeElement = documentButton;
  },
};

describe('PhoneTopBar return to call', () => {
  it('shows the return button and muted microphone when elsewhere', () => {
    const { renderer, button } = renderBar(callStore());
    const pill = button(RETURN);
    expect(pill.findByType('i').props.src).toBe('MicMute');
    const muted = renderer.root.findByProps({ id: pill.props['aria-describedby'] });
    expect(textOf(muted)).toBe('Microphone off');
    expect(muted.props.hidden).toBe(true);
  });

  it('shows the phone icon with no muted description when unmuted, and marks speaking', () => {
    const { button } = renderBar(callStore({ microphone: true, speaking: true }));
    const pill = button(RETURN);
    expect(pill.findByType('i').props.src).toBe('Phone');
    expect(pill.props['aria-describedby']).toBeUndefined();
    expect(pill.props['data-speaking']).toBe(true);
  });

  it.each([false, true])(
    'keeps the pill hidden in the call view when the drawer opens (agent: %s)',
    (agent) => {
      const inCallView = renderBar(callStore({ selected: HOME, agent }));
      expect(inCallView.buttons('Return to the call')).toHaveLength(0);
      act(() => inCallView.store.set(phoneNavDrawerOpenAtom, true));
      expect(inCallView.buttons('Return to the call')).toHaveLength(0);
    }
  );

  it.each([false, true])(
    'reopens the panel without navigating away from an open thread (agent: %s)',
    (agent) => {
      navigation.search = '?threadId=%24planning';
      const call = callStore({ selected: HOME, panel: null, agent });
      call.set(phoneNavDrawerOpenAtom, true);
      const { store, button } = renderBar(call);
      act(() => {
        button(RETURN).props.onClick({ currentTarget: documentButton });
      });
      expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
      expect(store.get(callPanelRoomAtom)).toBe(HOME);
      expect(navigation.navigateRoom).not.toHaveBeenCalled();
      expect(navigation.navigateRoomThread).not.toHaveBeenCalled();
    }
  );

  it('returns to the call from the keyboard, also while the drawer and its rail are away', () => {
    vi.stubGlobal('document', { ...documentButton.ownerDocument, activeElement: null });
    const { store } = renderBar(callStore({ panel: null }));
    act(() => {
      expect(runShortcut('callView', {} as KeyboardEvent)).toBe(true);
    });
    expect(store.get(callPanelRoomAtom)).toBe(HOME);
    expect(store.get(focusHandOffAtom)).toEqual({ to: 'panel', roomId: HOME, from: null });
    expect(navigation.navigateRoom).toHaveBeenCalledWith(HOME);
  });

  it('hides the button without a live call, including a failure awaiting dismissal', () => {
    expect(renderBar().buttons(RETURN)).toHaveLength(0);
    expect(renderBar(callStore({ phase: 'failed' })).buttons(RETURN)).toHaveLength(0);
  });

  it.each([false, true])('opens the panel and returns to its conversation (agent: %s)', (agent) => {
    const call = callStore({ agent, panel: null });
    call.set(phoneNavDrawerOpenAtom, true);
    const { store, button } = renderBar(call);
    act(() => {
      button(RETURN).props.onClick({ currentTarget: documentButton });
    });
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
    expect(store.get(callPanelRoomAtom)).toBe(HOME);
    expect(store.get(focusHandOffAtom)).toEqual({
      to: 'panel',
      roomId: HOME,
      from: documentButton,
    });
    if (agent) {
      expect(navigation.navigateRoomThread).toHaveBeenCalledWith(HOME, '$planning');
      expect(navigation.navigateRoom).not.toHaveBeenCalled();
    } else {
      expect(navigation.navigateRoom).toHaveBeenCalledWith(HOME);
      expect(navigation.navigateRoomThread).not.toHaveBeenCalled();
    }
  });
});

const draftPath = '/home/!draft:example.org/?threadId=%24draft';

function openDestinationOnPhone(
  path: string,
  pageBack?: 'active' | 'parked',
  drawerNav?: React.ReactNode
) {
  const store = createStore();
  function Page() {
    const location = useLocation();
    const navigate = useNavigate();
    useHistoryStackRecorder(undefined);
    return (
      <>
        <PhoneTopBar />
        {drawerNav && <PhoneNavDrawer nav={drawerNav} />}
        <main
          ref={(element) => {
            store.set(phonePageElementAtom, element);
          }}
        >
          {`${location.pathname}${location.search}` === draftPath ? (
            <button
              type="button"
              onClick={() =>
                void navigate(path, { state: destinationVisitState('page', 'return') })
              }
            >
              Open destination from draft
            </button>
          ) : (
            pageBack && (
              <div aria-hidden={pageBack === 'parked' || undefined}>
                <PhoneBackButton to="/home/" label="Page back" />
              </div>
            )
          )}
        </main>
      </>
    );
  }
  render(
    <Provider store={store}>
      <ScreenSizeProvider value={ScreenSize.Mobile}>
        <MemoryRouter initialEntries={[draftPath]}>
          <Page />
        </MemoryRouter>
      </ScreenSizeProvider>
    </Provider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Open destination from draft' }));
  return store;
}

describe('PhoneTopBar return ownership', () => {
  it.each([
    '/home/%23alias:example.org/?threadId=%24root',
    '/!space:example.org/!room:example.org/?threadId=%24root',
    '/threads/!room:example.org/?threadId=%24root',
  ])('keeps the drawer button when the page at %s owns Back', async (path) => {
    openDestinationOnPhone(path, 'active');
    expect(await screen.findByRole('button', { name: 'Navigation' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Page back' }));
    expect(screen.getByRole('button', { name: 'Open destination from draft' })).toBeTruthy();
  });

  it('supplies Back to the exact draft when only an inactive preview has a Back button', async () => {
    openDestinationOnPhone('/threads/!room:example.org/', 'parked');
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }));
    expect(screen.getByRole('button', { name: 'Open destination from draft' })).toBeTruthy();
  });

  it('offers Back to chat instead of a second chevron for a direct Connections detail', async () => {
    openDestinationOnPhone('/manage-connections/?view=models');
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Back to chat' }));
    expect(screen.getByRole('button', { name: 'Open destination from draft' })).toBeTruthy();
  });

  it('keeps Navigation open while Connections loads and restores focus after Escape', async () => {
    const store = openDestinationOnPhone(
      '/manage-connections/?view=models',
      'active',
      <button type="button">Drawer entry</button>
    );
    const pageBack = screen.getByRole('button', { name: 'Page back' });
    const menu = await screen.findByRole('button', { name: 'Navigation' });
    menu.focus();
    fireEvent.click(menu);
    const drawerEntry = screen.getByRole('button', { name: 'Drawer entry' });
    expect(document.activeElement).toBe(drawerEntry);
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);

    // The workspace replaces the loading status and no longer owns the origin return.
    await domAct(async () => {
      pageBack.removeAttribute('data-page-back-owner');
      await Promise.resolve();
    });

    expect(screen.queryByRole('button', { name: 'Back to chat' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Navigation', expanded: true })).toBe(menu);
    fireEvent.keyDown(drawerEntry, { key: 'Escape' });
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
    const back = await screen.findByRole('button', { name: 'Back to chat' });
    expect(document.activeElement).toBe(back);
    fireEvent.click(back);
    expect(screen.getByRole('button', { name: 'Open destination from draft' })).toBeTruthy();
  });
});
