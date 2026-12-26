// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoredSession } from '../../matrix/session/sessions';
import { personalStatusAtom, type PersonalStatusControl } from '../status/personalStatusState';
import { DesktopAccountMenu, DesktopAccountSwitcher } from './DesktopAccountActions';
import type { DesktopBridge, DesktopProfilesBridge } from '../../lib/desktopBridge';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import { desktopProfilesModalAtom } from '../../desktop-profiles/desktopProfilesModal';
import { AccountMenu, type AccountMenuAccount } from './AccountMenu';

vi.mock('../../matrix/session/sessions', async (original) => ({
  ...(await original<typeof import('../../matrix/session/sessions')>()),
  bindDesktopMoveLogin: () => 'fixture-login-id',
}));

vi.mock('./separateAppAvatar', () => ({ separateAppAvatar: async () => undefined }));

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});
vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  PopOut: ({
    content,
    position,
    anchor,
  }: {
    content: React.ReactNode;
    position?: string;
    anchor?: DOMRect;
  }) => (
    <div data-popout-position={position} data-popout-anchor={`${anchor?.left},${anchor?.top}`}>
      {content}
    </div>
  ),
}));
// Like the real one: a picture when the account has one, else its fallback.
vi.mock('../../avatars/UserAvatar', () => ({
  UserAvatar: ({ alt, src }: { alt: string; src?: string }) =>
    src ? <img data-avatar={alt} alt={alt} src={src} /> : <span data-avatar={alt} />,
}));
// jsdom lays nothing out, so every element counts as shown for the trap.
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: React.ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

const session = (sessionId: string, userId: string): StoredSession => ({
  sessionId,
  baseUrl: 'https://matrix.example.org',
  userId,
  deviceId: `DEVICE_${sessionId}`,
  accessToken: `token-${sessionId}`,
  lastUsedAt: 1,
});

const BOB: AccountMenuAccount = {
  session: session('b', '@bob:matrix.org'),
  displayName: 'Bob',
};
const CAROL: AccountMenuAccount = {
  session: session('c', '@carol:example.org'),
  displayName: 'Carol',
};

const open = (
  others: AccountMenuAccount[],
  options?: {
    withManage?: boolean;
    desktop?: ReturnType<typeof separateApps>;
    below?: boolean;
    avatarUrl?: string;
    status?: PersonalStatusControl;
  }
) => {
  const store = createStore();
  store.set(personalStatusAtom, options?.status);
  const withManage = options?.withManage ?? others.length > 0;
  const anchor = document.createElement('button');
  anchor.textContent = 'Account';
  document.body.append(anchor);
  anchor.focus();
  const props = {
    onOpenSettings: vi.fn(),
    onSwitchAccount: vi.fn(),
    onAddAccount: vi.fn(),
    onSignOut: vi.fn(),
    onManageAccounts: withManage ? vi.fn() : undefined,
    onClose: vi.fn(),
  };
  const menu = {
    ...props,
    anchor,
    active: { userId: '@alice:mindroom.chat', displayName: 'Alice', avatarUrl: options?.avatarUrl },
    others,
    below: options?.below,
  };
  render(
    <Provider store={store}>
      {options?.desktop ? (
        <DesktopAccountMenu {...menu} {...options.desktop} />
      ) : (
        <AccountMenu {...menu} />
      )}
    </Provider>
  );
  return { anchor, ...props };
};

const entryNames = () =>
  within(screen.getByRole('menu'))
    .getAllByRole('menuitem')
    .map((item) => item.getAttribute('aria-label') ?? item.textContent);

const viewportHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight');
const setViewportHeight = (value: number) =>
  Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value });

/** A button whose box the test moves, as a resize moves the rail's. */
const anchorAt = (top: number, left: number) => {
  const anchor = document.createElement('button');
  const box = { top, left };
  anchor.getBoundingClientRect = () =>
    ({ ...box, bottom: box.top + 40, right: box.left + 40, width: 40, height: 40 }) as DOMRect;
  document.body.append(anchor);
  return { anchor, box };
};

const openAt = (anchor: HTMLElement, below = false) =>
  render(
    <AccountMenu
      anchor={anchor}
      active={{ userId: '@alice:mindroom.chat', displayName: 'Alice' }}
      others={[BOB, CAROL]}
      below={below}
      onOpenSettings={vi.fn()}
      onSwitchAccount={vi.fn()}
      onAddAccount={vi.fn()}
      onSignOut={vi.fn()}
      onManageAccounts={vi.fn()}
      onClose={vi.fn()}
    />
  );

const heightCap = () => (screen.getByRole('menu').parentElement as HTMLElement).style.maxBlockSize;

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  if (viewportHeight) {
    Object.defineProperty(document.documentElement, 'clientHeight', viewportHeight);
  } else {
    Reflect.deleteProperty(document.documentElement, 'clientHeight');
  }
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

describe('AccountMenu', () => {
  it('names the menu for the active account and lists switching and actions in visual order', () => {
    open([BOB, CAROL]);
    expect(screen.getByRole('menu', { name: 'Alice @alice:mindroom.chat' })).toBeTruthy();
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByText('@alice:mindroom.chat')).toBeTruthy();
    expect(entryNames()).toEqual([
      'Switch to account Bob (@bob:matrix.org)',
      'Switch to account Carol (@carol:example.org)',
      'Add account',
      'Manage accounts',
      'Settings',
      'Log out',
    ]);
    // Each account shows its picture, name and Matrix ID.
    const bob = screen.getByRole('menuitem', { name: 'Switch to account Bob (@bob:matrix.org)' });
    expect(within(bob).getByText('@bob:matrix.org')).toBeTruthy();
    expect(bob.querySelector('[data-avatar="Bob"]')).toBeTruthy();
  });

  it('puts the status first, with its end, and opens its dialog from the button', () => {
    const edit = vi.fn();
    const control = { save: vi.fn(), refresh: vi.fn(), edit };
    const status = {
      text: 'Focus mode',
      expires_at: new Date(new Date().setHours(23, 59, 0, 0)).toISOString(),
      set_by_agent: null,
      set_at: new Date().toISOString(),
      source_url: null,
    };
    const { anchor, onClose } = open([BOB], { status: { ...control, status } });
    const entries = within(screen.getByRole('menu')).getAllByRole('menuitem');
    const statusRow = screen.getByRole('menuitem', { name: 'Focus mode until 11:59 PM' });
    expect(entries[0]).toBe(statusRow);
    fireEvent.click(statusRow);
    expect(onClose).toHaveBeenCalled();
    expect(edit).toHaveBeenCalledExactlyOnceWith(anchor);
    cleanup();
    open([], { status: { ...control, status: null } });
    expect(entryNames()).toEqual(['Set a status', 'Add account', 'Settings', 'Log out']);
  });

  it('keeps account pictures out of the accessibility tree, where a menu holds only its items', () => {
    open([{ ...BOB, avatarUrl: 'blob:bob-picture' }], { avatarUrl: 'blob:alice-picture' });
    const menu = screen.getByRole('menu');
    // Both pictures are drawn, the signed-in account's in the header and Bob's in his row.
    expect(menu.querySelector('img[data-avatar="Alice"]')).toBeTruthy();
    expect(menu.querySelector('img[data-avatar="Bob"]')).toBeTruthy();
    expect(within(menu).queryAllByRole('img')).toEqual([]);
    // The names they would have read out are still there: the menu's and the row's.
    expect(menu.getAttribute('aria-labelledby')).toBeTruthy();
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(
      screen.getByRole('menuitem', { name: 'Switch to account Bob (@bob:matrix.org)' })
    ).toBeTruthy();
  });

  it('omits Manage accounts when its handler is absent', () => {
    open([]);
    expect(entryNames()).toEqual(['Add account', 'Settings', 'Log out']);
    // Settings shows its shortcut beside its name, not in it, and names it for assistive technology.
    const settings = screen.getByRole('menuitem', { name: 'Settings' });
    expect(settings.textContent).toBe('Settings');
    expect(settings.getAttribute('aria-keyshortcuts')).toBe('Control+,');
    expect(settings.querySelector('[data-keys]')?.getAttribute('data-keys')).toBe('Ctrl+,');
  });

  it('closes and switches when an account is chosen', () => {
    const { onClose, onSwitchAccount } = open([BOB, CAROL]);
    fireEvent.click(screen.getByRole('menuitem', { name: /Carol/ }));
    expect(onClose).toHaveBeenCalled();
    expect(onSwitchAccount).toHaveBeenCalledWith(CAROL.session);
  });

  it('closes before opening Settings, managing accounts, adding an account or signing out', () => {
    const { onClose, onOpenSettings, onManageAccounts, onAddAccount, onSignOut } = open([BOB]);
    const calls: string[] = [];
    const record = (name: string) => () => {
      calls.push(name);
    };
    onClose.mockImplementation(record('close'));
    onOpenSettings.mockImplementation(record('settings'));
    onManageAccounts?.mockImplementation(record('manage'));
    onAddAccount.mockImplementation(record('add account'));
    onSignOut.mockImplementation(record('logout'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Manage accounts' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add account' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Log out' }));
    // Each press closes the menu first, then acts, so what opens next finds the menu gone.
    expect(calls).toEqual([
      'close',
      'settings',
      'close',
      'manage',
      'close',
      'add account',
      'close',
      'logout',
    ]);
  });

  it('walks every actionable item in visual order with the arrow keys and closes on Escape', async () => {
    const { anchor, onClose } = open([BOB, CAROL]);
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem');
    expect(items).toHaveLength(6);
    // A pointer press keeps focus on the button (installOverlayFocus moves it for Enter or Space).
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(document.activeElement).toBe(anchor);
    const arrow = (key: 'ArrowDown' | 'ArrowUp', keyCode: number) =>
      fireEvent.keyDown(document.activeElement ?? document.body, { key, keyCode, which: keyCode });
    for (const item of items) {
      arrow('ArrowDown', 40);
      expect(document.activeElement).toBe(item);
    }
    arrow('ArrowDown', 40);
    expect(document.activeElement).toBe(items[0]);
    arrow('ArrowUp', 38);
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('closes on a press elsewhere but leaves a press on its own button to the button', () => {
    const { anchor, onClose } = open([BOB]);
    fireEvent.mouseDown(anchor);
    fireEvent.click(anchor);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalled();
  });

  it('places the menu below the anchor on phones', () => {
    open([], { below: true });
    expect(
      document.querySelector('[data-popout-position]')?.getAttribute('data-popout-position')
    ).toBe('Bottom');
  });

  it('caps menu height to available viewport space for short windows', () => {
    setViewportHeight(320);
    openAt(anchorAt(268, 10).anchor);
    expect(heightCap()).toMatch(/^min\(300px,/);
    cleanup();

    openAt(anchorAt(6, 340).anchor, true);
    expect(heightCap()).toMatch(/^min\(258px,/);
  });

  it('measures the button and the window again when the window resizes', () => {
    setViewportHeight(800);
    const { anchor, box } = anchorAt(6, 580);
    openAt(anchor, true);
    expect(heightCap()).toMatch(/^min\(738px,/);
    const placedAt = () =>
      document.querySelector('[data-popout-position]')?.getAttribute('data-popout-anchor');
    expect(placedAt()).toBe('580,6');

    // The window shrinks under the open menu, and the button moves with its bar.
    setViewportHeight(360);
    box.left = 340;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(heightCap()).toMatch(/^min\(298px,/);
    expect(placedAt()).toBe('340,6');
    expect(
      document.querySelector('[data-popout-position]')?.getAttribute('data-popout-position')
    ).toBe('Bottom');
  });

  it('scrolls an item that takes focus into view inside the scrolling body', () => {
    // jsdom lays nothing out and has no scrollIntoView.
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    open([BOB]);
    // The app's focus manager focuses the first row without scrolling when opened by keyboard.
    const bob = screen.getByRole('menuitem', { name: /Bob/ });
    bob.focus({ preventScroll: true });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest', inline: 'nearest' });
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(bob);

    const logout = screen.getByRole('menuitem', { name: 'Log out' });
    logout.focus();
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(logout);
  });
});

function separateApps() {
  const identity = (stored: StoredSession) => ({
    userId: stored.userId,
    baseUrl: stored.baseUrl,
    deviceId: stored.deviceId,
  });
  const rows = [
    { id: 'default', name: 'Home' },
    {
      id: 'bob',
      name: 'Bob’s app',
      account: identity(BOB.session),
      moving: { ...identity(BOB.session), from: 'default' },
    },
    { id: 'carol', name: 'Research', account: identity(CAROL.session) },
  ].map((row) => ({ ...row, running: true, previewDataUrl: 'data:image/png;base64,AA==' }));
  const result = { ok: true, value: undefined } as const;
  const openAccount = vi.fn<DesktopProfilesBridge['openAccount']>().mockResolvedValue(result);
  const openApp = vi.fn<DesktopProfilesBridge['open']>().mockResolvedValue(result);
  return {
    bridge: { onShellEvent: () => () => undefined } as unknown as DesktopBridge,
    profiles: {
      currentId: 'default',
      list: async () => ({ ok: true, value: { profiles: rows } }),
      openAccount,
      open: openApp,
    } as unknown as DesktopProfilesBridge,
    openAccount,
    openApp,
    onError: vi.fn(),
  };
}

it('shows one row for a stored account and opens reported accounts that only live in another app', async () => {
  const desktop = separateApps();
  const { onSwitchAccount } = open([BOB], { desktop });
  const research = await screen.findByRole('menuitem', {
    name: /^Research\s*@carol:example\.org$/,
  });
  expect(entryNames().slice(0, 3)).toEqual([
    `Switch to account Bob (${BOB.session.userId})`,
    'Open Bob as a separate app',
    `Research${CAROL.session.userId}`,
  ]);
  fireEvent.click(screen.getByRole('menuitem', { name: /^Switch to account Bob/ }));
  expect(onSwitchAccount).toHaveBeenCalledExactlyOnceWith(BOB.session);
  fireEvent.click(research);
  expect(desktop.openApp).toHaveBeenCalledExactlyOnceWith('carol');
  desktop.openAccount.mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR' });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open Bob as a separate app' }));
  await waitFor(() => expect(desktop.onError).toHaveBeenCalledOnce());
  expect(desktop.openAccount).toHaveBeenCalledExactlyOnceWith({
    userId: BOB.session.userId,
    baseUrl: BOB.session.baseUrl,
    name: 'Bob',
    sourceLoginId: 'fixture-login-id',
    iconPng: undefined,
  });
});

it('lists separate apps and pending moves in Manage accounts, with a direct Edit action', async () => {
  const { bridge, profiles, openApp } = separateApps();
  render(
    <DesktopAccountSwitcher
      bridge={bridge}
      profiles={profiles}
      accounts={[
        { session: session('a', '@alice:example.org'), active: true },
        { session: BOB.session, displayName: 'Bob', active: false },
      ]}
      onSwitchAccount={vi.fn()}
      onOpenSettings={vi.fn()}
      onRemoveAccount={vi.fn()}
      onClose={vi.fn()}
    />
  );
  expect(
    await screen.findByText(
      'This account stays here until it is signed in and verified in its separate app.'
    )
  ).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Open as separate app' })).toHaveLength(1);
  const [home, bob, research] = screen.getAllByRole('listitem');
  expect(within(home!).getByText('This app')).toBeTruthy();
  expect(within(home!).queryByRole('button', { name: 'Open' })).toBeNull();
  fireEvent.click(within(research!).getByRole('button', { name: 'Open' }));
  await waitFor(() =>
    expect(within(bob!).getByRole<HTMLButtonElement>('button', { name: 'Edit' }).disabled).toBe(
      false
    )
  );
  expect(openApp).toHaveBeenCalledExactlyOnceWith('carol');
  const edit = within(bob!).getByRole('button', { name: 'Edit' });
  try {
    fireEvent.click(edit);
    expect(appJotaiStore.get(desktopProfilesModalAtom)).toEqual({ initialId: 'bob', opener: edit });
  } finally {
    appJotaiStore.set(desktopProfilesModalAtom, null);
  }
});
