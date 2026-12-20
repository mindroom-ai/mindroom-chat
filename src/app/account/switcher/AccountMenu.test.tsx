// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { installOverlayFocus } from '../../lib/overlayFocus';
import type { StoredSession } from '../../matrix/session/sessions';
import { AccountMenu, type AccountMenuAccount } from './AccountMenu';
import { MenuScrollBody, MenuSurface } from './AccountMenu.css';

vi.mock('react-i18next', async (original) => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    ...(await original<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: translateFromEn }),
  };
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

const saveReadingNote = vi.hoisted(() => vi.fn<() => Promise<void> | undefined>());

vi.mock('../../plugins/pluginEntries', () => {
  const pending = new Promise<never>(() => undefined);
  return {
    pluginEntries: [
      {
        id: 'reading-aid',
        version: '1.0.0',
        plugin: {
          accountAvatarBadge: [({ userId }: { userId: string }) => <span>Badge for {userId}</span>],
          accountMenuSlot: [
            ({ closeMenu }: { closeMenu: () => void }) => (
              <form>
                <input aria-label="Reading note" />
                <button
                  type="button"
                  onClick={() => {
                    const pending = saveReadingNote();
                    if (pending) void pending.then(closeMenu);
                    else closeMenu();
                  }}
                >
                  Done
                </button>
              </form>
            ),
            () => {
              throw new Error('Failed contribution');
            },
            () => React.use(pending),
          ],
        },
      },
    ],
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

const READING_AID_OFF = { plugins: { 'reading-aid': { enabled: false } } } as ClientConfig;
const READING_AID_ON = { plugins: { 'reading-aid': { enabled: true } } } as ClientConfig;

const open = (
  others: AccountMenuAccount[],
  options?: {
    withProfiles?: boolean;
    below?: boolean;
    avatarUrl?: string;
    config?: ClientConfig;
    keyboard?: boolean;
  }
) => {
  const anchor = document.createElement('button');
  anchor.textContent = 'Account';
  document.body.append(anchor);
  anchor.focus();
  if (options?.keyboard) fireEvent.keyDown(anchor, { key: 'Enter' });
  const props = {
    onOpenSettings: vi.fn(),
    onSwitchAccount: vi.fn(),
    onAddAccount: vi.fn(),
    onSignOut: vi.fn(),
    onManageAccounts: others.length > 0 ? vi.fn() : undefined,
    onOpenProfiles: options?.withProfiles ? vi.fn() : undefined,
    onClose: vi.fn(),
  };
  render(
    <ClientConfigProvider value={options?.config ?? READING_AID_OFF}>
      <AccountMenu
        anchor={anchor}
        active={{
          userId: '@alice:mindroom.chat',
          displayName: 'Alice',
          avatarUrl: options?.avatarUrl,
        }}
        others={others}
        below={options?.below}
        {...props}
      />
    </ClientConfigProvider>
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
    <ClientConfigProvider value={READING_AID_OFF}>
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
    </ClientConfigProvider>
  );

const heightCap = () =>
  screen.getByRole('menu').closest<HTMLElement>(`.${MenuSurface}`)?.style.maxBlockSize;

afterEach(() => {
  saveReadingNote.mockReset();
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
  it('renders the centered identity, Other accounts section with Manage, and split footer with multiple accounts', () => {
    open([BOB, CAROL]);
    const menu = screen.getByRole('menu');
    expect(menu.getAttribute('aria-labelledby')).toBeTruthy();
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByText('@alice:mindroom.chat')).toBeTruthy();
    expect(screen.getByText('Other accounts')).toBeTruthy();
    expect(entryNames()).toEqual([
      'Settings',
      'Manage',
      'Switch to account Bob (@bob:matrix.org)',
      'Switch to account Carol (@carol:example.org)',
      'Add account',
      'Log out',
    ]);
    // Each account shows its picture, name and Matrix ID.
    const bob = screen.getByRole('menuitem', { name: 'Switch to account Bob (@bob:matrix.org)' });
    expect(within(bob).getByText('@bob:matrix.org')).toBeTruthy();
    expect(bob.querySelector('[data-avatar="Bob"]')).toBeTruthy();
  });

  it.each([false, true])(
    'places interactive contributions between identity and Settings without taking initial focus (below=%s)',
    async (below) => {
      const visible = vi
        .spyOn(HTMLElement.prototype, 'getClientRects')
        .mockReturnValue([{}] as unknown as DOMRectList);
      const uninstall = installOverlayFocus(document);
      try {
        let opened: ReturnType<typeof open>;
        await act(async () => {
          opened = open([BOB], {
            below,
            keyboard: true,
            config: { plugins: { 'reading-aid': { enabled: true } } } as ClientConfig,
          });
        });
        const { onClose, onOpenSettings } = opened!;
        expect(screen.getByText('Badge for @alice:mindroom.chat')).toBeTruthy();
        expect(screen.queryByText(`Badge for ${BOB.session.userId}`)).toBeNull();
        const identity = screen.getByText('@alice:mindroom.chat');
        const input = screen.getByRole('textbox', { name: 'Reading note' });
        const settings = screen.getByRole('menuitem', { name: 'Settings' });
        expect(input.closest('[role="menu"]')).toBeNull();
        const scroller = identity.closest(`.${MenuScrollBody}`);
        expect(scroller?.contains(input)).toBe(true);
        const menu = screen.getByRole('menu');
        const nativeScroller = settings.closest(`.${MenuScrollBody}`);
        expect(menu.contains(nativeScroller)).toBe(true);
        expect(menu.contains(screen.getByRole('menuitem', { name: 'Add account' }))).toBe(true);
        expect(nativeScroller?.contains(screen.getByRole('menuitem', { name: 'Log out' }))).toBe(
          false
        );
        expect(
          identity.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
        expect(
          input.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
        await waitFor(() => expect(document.activeElement).toBe(settings));
        input.focus();
        expect(fireEvent.keyDown(input, { key: 'Home' })).toBe(true);
        expect(document.activeElement).toBe(input);
        fireEvent.click(screen.getByRole('button', { name: 'Done' }));
        expect(onClose).toHaveBeenCalled();
        fireEvent.click(settings);
        expect(onOpenSettings).toHaveBeenCalled();
      } finally {
        uninstall();
        visible.mockRestore();
      }
    }
  );

  it.each(['Escape and reopening', 'an account session change'])(
    'keeps the new draft open when an old save finishes after %s',
    async (change) => {
      let finishSave!: () => void;
      const pending = new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      saveReadingNote.mockReturnValueOnce(pending);
      const noop = () => undefined;
      function MenuHost({ sessionId }: { sessionId: string }) {
        const [anchor, setAnchor] = React.useState<HTMLElement>();
        const closeMenu = React.useCallback(() => setAnchor(undefined), []);
        return (
          <>
            <button type="button" onClick={(event) => setAnchor(event.currentTarget)}>
              Open account
            </button>
            {anchor && (
              <AccountMenu
                anchor={anchor}
                active={{ sessionId, userId: '@alice:example.org', displayName: 'Alice' }}
                others={[]}
                onOpenSettings={noop}
                onSwitchAccount={noop}
                onAddAccount={noop}
                onSignOut={noop}
                onClose={closeMenu}
              />
            )}
          </>
        );
      }
      const menuHost = (sessionId: string) => (
        <ClientConfigProvider value={READING_AID_ON}>
          <MenuHost sessionId={sessionId} />
        </ClientConfigProvider>
      );
      const { rerender } = render(menuHost('first'));
      const openMenu = () =>
        act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Open account' }));
        });
      const note = () => screen.getByRole('textbox', { name: 'Reading note' });
      const queryNote = () => screen.queryByRole('textbox', { name: 'Reading note' });
      const done = () => fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      await openMenu();
      const oldNote = note();
      fireEvent.change(oldNote, { target: { value: 'Old note' } });
      done();
      expect(queryNote()).toBe(oldNote);

      if (change === 'Escape and reopening') {
        oldNote.focus();
        await act(async () => {
          fireEvent.keyDown(oldNote, { key: 'Escape' });
        });
        expect(queryNote()).toBeNull();
        await openMenu();
      } else {
        await act(async () => rerender(menuHost('second')));
      }
      const newNote = note();
      expect(newNote).not.toBe(oldNote);
      fireEvent.change(newNote, { target: { value: 'New draft' } });
      await act(async () => finishSave());
      expect(queryNote()).toBe(newNote);
      expect(newNote).toHaveProperty('value', 'New draft');
      done();
      expect(queryNote()).toBeNull();
    }
  );

  it('keeps account pictures out of the accessibility tree, where a menu holds only its items', () => {
    open([{ ...BOB, avatarUrl: 'blob:bob-picture' }], { avatarUrl: 'blob:alice-picture' });
    const menu = screen.getByRole('menu');
    const surface = menu.closest(`.${MenuSurface}`);
    // Both pictures are drawn, the signed-in account's in the header and Bob's in his row.
    expect(surface?.querySelector('img[data-avatar="Alice"]')).toBeTruthy();
    expect(menu.querySelector('img[data-avatar="Bob"]')).toBeTruthy();
    expect(screen.queryAllByRole('img')).toEqual([]);
    // The names they would have read out are still there: the menu's and the row's.
    expect(menu.getAttribute('aria-labelledby')).toBeTruthy();
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(
      screen.getByRole('menuitem', { name: 'Switch to account Bob (@bob:matrix.org)' })
    ).toBeTruthy();
  });

  it('names Manage by its visible label and describes it with the Other accounts heading', () => {
    open([BOB]);
    // Voice control speaks the visible word, so the name is that word in every language.
    const manage = screen.getByRole('menuitem', { name: 'Manage' });
    expect(manage.hasAttribute('aria-label')).toBe(false);
    expect(manage.textContent).toBe('Manage');
    const description = document.getElementById(manage.getAttribute('aria-describedby') ?? '');
    expect(description?.textContent).toBe('Other accounts');
  });

  it('omits the Other accounts section and Manage with a single account', () => {
    open([]);
    expect(screen.queryByText(/^Badge for/)).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Reading note' })).toBeNull();
    expect(screen.queryByText('Other accounts')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Manage' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Profiles' })).toBeNull();
    expect(entryNames()).toEqual(['Settings', 'Add account', 'Log out']);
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
    fireEvent.click(screen.getByRole('menuitem', { name: 'Manage' }));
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
    // Settings -> Manage -> Bob -> Carol -> Add account -> Log out -> wraps to Settings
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

  it('asks to reveal focus with nearest scrolling, including the footer', () => {
    // jsdom lays nothing out and has no scrollIntoView.
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    open([BOB]);
    // The app's focus manager focuses Settings without scrolling when the menu opens by keyboard.
    const settings = screen.getByRole('menuitem', { name: 'Settings' });
    settings.focus({ preventScroll: true });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest', inline: 'nearest' });
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(settings);

    const bob = screen.getByRole('menuitem', { name: /Bob/ });
    bob.focus();
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(bob);

    // In the shared overflow layout the footer can need revealing too.
    const logout = screen.getByRole('menuitem', { name: 'Log out' });
    logout.focus();
    expect(scrollIntoView).toHaveBeenCalledTimes(3);
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(logout);
  });
});

it('offers the optional Profiles entry even with only one signed-in account', () => {
  const { onOpenProfiles, onClose } = open([], { withProfiles: true });
  expect(entryNames()).toEqual(['Settings', 'Profiles', 'Add account', 'Log out']);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Profiles' }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(onOpenProfiles).toHaveBeenCalledOnce();
});
