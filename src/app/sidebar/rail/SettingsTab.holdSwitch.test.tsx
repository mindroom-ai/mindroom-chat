// @vitest-environment jsdom
import React from 'react';
import { Provider, createStore } from 'jotai';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveSession, type StoredSession } from '../../matrix/session/sessions';
import { useActiveSession, useStoredSessions } from '../../matrix/session/useSessionStore';
import { ACCOUNT_HOLD_MS } from '../../account/switcher/useAccountHoldSwitch';
import { SettingsTab } from './SettingsTab';

const navigate = vi.fn();

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { ...actual, useTranslation: () => ({ t: translateFromEn }) };
});

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigate };
});

vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  PopOut: ({ content, position }: { content: React.ReactNode; position?: string }) => (
    <div data-popout-position={position}>{content}</div>
  ),
  TooltipProvider: ({ children }: { children: (ref: () => void) => React.ReactNode }) => (
    <>{children(() => undefined)}</>
  ),
}));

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

vi.mock('../../avatars/UserAvatar', () => ({
  UserAvatar: ({ alt }: { alt: string }) => <span data-avatar={alt} />,
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getUserId: () => '@alice:mindroom.chat',
    getHomeserverUrl: () => 'https://mindroom.chat',
    getAccessToken: () => 'token-a',
  }),
}));

vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

vi.mock('../../members/useUserProfile', () => ({
  useUserProfile: () => ({
    displayName: 'Alice',
    avatarUrl: undefined,
    isAvatarResolved: true,
    isDisplayNameResolved: true,
  }),
}));

vi.mock('../../matrix/session/useSessionStore', () => ({
  useActiveSession: vi.fn(),
  useStoredSessions: vi.fn(),
}));

vi.mock('../../matrix/session/sessions', () => ({
  setActiveSession: vi.fn(),
  updateSessionProfile: vi.fn(),
}));

const activeSession: StoredSession = {
  sessionId: 'session-a',
  baseUrl: 'https://chat.mindroom.chat',
  userId: '@alice:mindroom.chat',
  deviceId: 'DEVICE_A',
  accessToken: 'token-a',
  lastUsedAt: 30,
};

const bobSession: StoredSession = {
  sessionId: 'session-b',
  baseUrl: 'https://matrix.org',
  userId: '@bob:matrix.org',
  deviceId: 'DEVICE_B',
  accessToken: 'token-b',
  lastUsedAt: 20,
  lastKnownDisplayName: 'Bob',
  lastKnownPath: '/home',
};

const carolSession: StoredSession = {
  sessionId: 'session-c',
  baseUrl: 'https://example.org',
  userId: '@carol:example.org',
  deviceId: 'DEVICE_C',
  accessToken: 'token-c',
  lastUsedAt: 10,
  lastKnownDisplayName: 'Carol',
  lastKnownPath: '/explore',
};

const rect = (left: number, top: number, width: number, height: number): DOMRect => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
  width,
  height,
  x: left,
  y: top,
  toJSON: () => ({}),
});

const pointerEvent = (
  type: string,
  init: { pointerId?: number; button?: number; clientX?: number; clientY?: number } = {}
) => {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  Object.defineProperty(event, 'pointerType', { value: 'touch' });
  Object.defineProperty(event, 'isPrimary', { value: true });
  return event;
};

/** The quick menu, which has no role: it is the pointer's alone. */
const quickMenu = () => document.querySelector<HTMLElement>('[data-quick-account-menu]');

const renderTab = (
  props: { inTopBar?: boolean } = {},
  sessions: StoredSession[] = [activeSession, bobSession, carolSession]
) => {
  vi.mocked(useActiveSession).mockReturnValue(activeSession);
  vi.mocked(useStoredSessions).mockReturnValue(sessions);
  const store = createStore();
  return render(
    <Provider store={store}>
      <SettingsTab {...props} />
    </Provider>
  );
};

beforeEach(() => {
  vi.useFakeTimers();
  navigate.mockReset();
  vi.mocked(setActiveSession).mockReset();
  vi.mocked(setActiveSession).mockImplementation((id) =>
    [activeSession, bobSession, carolSession].find((s) => s.sessionId === id)
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.documentElement.style.removeProperty('user-select');
  document.documentElement.style.removeProperty('-webkit-user-select');
  document.documentElement.style.removeProperty('-webkit-touch-callout');
});

it('offers Manage accounts even when only one desktop account is stored', () => {
  vi.stubGlobal('mindroomDesktop', {});
  renderTab({}, [activeSession]);
  fireEvent.click(screen.getByRole('button', { name: 'Open account menu for Alice' }));
  expect(screen.getByRole('menuitem', { name: 'Manage accounts' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: 'Profiles' })).toBeNull();
});

describe('SettingsTab hold-and-swipe account switch', () => {
  it.each([
    {
      surface: 'rail',
      desktop: false,
      inTopBar: false,
      expectedPosition: 'Right',
      expectedOrder: ['session-c', 'session-b'],
    },
    {
      surface: 'phone top bar',
      desktop: false,
      inTopBar: true,
      expectedPosition: 'Bottom',
      expectedOrder: ['session-b', 'session-c'],
    },
    {
      surface: 'desktop rail',
      desktop: true,
      inTopBar: false,
      expectedPosition: 'Right',
      expectedOrder: ['session-c', 'session-b'],
    },
  ])(
    'switches accounts on hold-and-swipe on the $surface without opening AccountMenu',
    async ({ inTopBar, expectedPosition, expectedOrder, desktop }) => {
      const open = vi.fn().mockResolvedValue({ ok: true });
      const getStatus = vi.fn();
      if (desktop)
        vi.stubGlobal('mindroomDesktop', {
          profiles: {
            currentId: 'default',
            open,
            list: async () => ({
              ok: true,
              value: { profiles: [{ id: 'other', account: bobSession }] },
            }),
          },
          meetingCapture: { getStatus },
        });
      renderTab({ inTopBar });
      const trigger = screen.getByRole('button', { name: 'Open account menu for Alice' });
      trigger.getBoundingClientRect = () => rect(10, 400, 42, 42);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');

      fireEvent(trigger, pointerEvent('pointerdown', { pointerId: 1, clientX: 25, clientY: 420 }));
      act(() => {
        vi.advanceTimersByTime(ACCOUNT_HOLD_MS);
      });

      // `aria-expanded` is AccountMenu's, the menu `aria-haspopup` names; no menu is open.
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByRole('menu')).toBeNull();
      expect(
        document.querySelector('[data-popout-position]')?.getAttribute('data-popout-position')
      ).toBe(expectedPosition);

      const menu = quickMenu()!;
      const rows = Array.from(menu.querySelectorAll('[data-quick-account-session-id]'));
      expect(rows.map((row) => row.getAttribute('data-quick-account-session-id'))).toEqual(
        expectedOrder
      );

      // Give list container and rows geometry and drag onto Bob.
      const list = menu.querySelector<HTMLElement>('[data-quick-account-list]')!;
      list.getBoundingClientRect = () => rect(76, 256, 228, 98);
      const bobRow = menu.querySelector<HTMLElement>(
        '[data-quick-account-session-id="session-b"]'
      )!;
      const carolRow = menu.querySelector<HTMLElement>(
        '[data-quick-account-session-id="session-c"]'
      )!;
      bobRow.getBoundingClientRect = () => rect(80, 260, 220, 44);
      carolRow.getBoundingClientRect = () => rect(80, 306, 220, 44);

      fireEvent(window, pointerEvent('pointermove', { pointerId: 1, clientX: 150, clientY: 280 }));
      expect(bobRow.getAttribute('data-highlighted')).toBe('true');

      fireEvent(window, pointerEvent('pointerup', { pointerId: 1, clientX: 150, clientY: 280 }));
      // Synthetic click following pointerup must not open AccountMenu.
      fireEvent.click(trigger, { detail: 1 });

      if (desktop) {
        vi.useRealTimers();
        await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith('other'));
        expect(getStatus).not.toHaveBeenCalled();
        expect(setActiveSession).not.toHaveBeenCalled();
      } else {
        expect(setActiveSession).toHaveBeenCalledWith('session-b');
        expect(navigate).toHaveBeenCalledWith('/home');
      }
      expect(quickMenu()).toBeNull();
      expect(screen.queryByRole('menu')).toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    }
  );

  it.each([false, true])('still opens AccountMenu on a short tap (inTopBar=%s)', (inTopBar) => {
    renderTab({ inTopBar });
    const trigger = screen.getByRole('button', { name: 'Open account menu for Alice' });

    fireEvent(trigger, pointerEvent('pointerdown', { pointerId: 1, clientX: 25, clientY: 420 }));
    act(() => {
      vi.advanceTimersByTime(ACCOUNT_HOLD_MS - 60);
    });
    fireEvent(window, pointerEvent('pointerup', { pointerId: 1, clientX: 25, clientY: 420 }));
    fireEvent.click(trigger, { detail: 1 });

    expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeTruthy();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(setActiveSession).not.toHaveBeenCalled();
  });

  it('does not open QuickAccountMenu on hold when only one account is signed in', () => {
    renderTab({ inTopBar: false }, [activeSession]);
    const trigger = screen.getByRole('button', { name: 'Open account menu for Alice' });

    fireEvent(trigger, pointerEvent('pointerdown', { pointerId: 1, clientX: 25, clientY: 420 }));
    act(() => {
      vi.advanceTimersByTime(ACCOUNT_HOLD_MS + 100);
    });

    expect(quickMenu()).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('does not open AccountMenu after Escape cancels an open quick menu and pointer lifts on the avatar', () => {
    renderTab({ inTopBar: false });
    const trigger = screen.getByRole('button', { name: 'Open account menu for Alice' });

    fireEvent(trigger, pointerEvent('pointerdown', { pointerId: 1, clientX: 25, clientY: 420 }));
    act(() => {
      vi.advanceTimersByTime(ACCOUNT_HOLD_MS);
    });
    expect(quickMenu()).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(quickMenu()).toBeNull();

    fireEvent(window, pointerEvent('pointerup', { pointerId: 1, clientX: 25, clientY: 420 }));
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.queryByRole('menu')).toBeNull();

    // A subsequent keyboard activation opens AccountMenu normally.
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(trigger, { detail: 0 });
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeTruthy();
  });

  it('does not open AccountMenu when a touch lifts on the avatar with a touchend alone and its click comes at once', () => {
    renderTab({ inTopBar: true });
    const trigger = screen.getByRole('button', { name: 'Open account menu for Alice' });
    trigger.getBoundingClientRect = () => rect(10, 400, 42, 42);

    fireEvent(trigger, pointerEvent('pointerdown', { pointerId: 1, clientX: 25, clientY: 420 }));
    act(() => {
      vi.advanceTimersByTime(ACCOUNT_HOLD_MS);
    });
    expect(quickMenu()).toBeTruthy();

    // No pointerup: the web view sends the touchend and the click, before any timer runs.
    const touchEnd = new Event('touchend', { bubbles: true, cancelable: true });
    Object.defineProperty(touchEnd, 'touches', { value: [] });
    Object.defineProperty(touchEnd, 'changedTouches', { value: [{ clientX: 25, clientY: 420 }] });
    fireEvent(window, touchEnd);
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.queryByRole('menu')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(quickMenu()).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(setActiveSession).not.toHaveBeenCalled();
  });

  it('does not open AccountMenu when the window lost focus mid-hold and the pointer, still down, lifts on the avatar after coming back', () => {
    renderTab({ inTopBar: false });
    const trigger = screen.getByRole('button', { name: 'Open account menu for Alice' });

    fireEvent(trigger, pointerEvent('pointerdown', { pointerId: 1, clientX: 25, clientY: 420 }));
    act(() => {
      vi.advanceTimersByTime(ACCOUNT_HOLD_MS);
    });
    expect(quickMenu()).toBeTruthy();

    fireEvent.blur(window);
    expect(quickMenu()).toBeNull();

    // No press comes before this click: it is the lift of the pointer that held the quick menu.
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    // A new tap opens AccountMenu as always.
    fireEvent(trigger, pointerEvent('pointerdown', { pointerId: 2, clientX: 25, clientY: 420 }));
    fireEvent(window, pointerEvent('pointerup', { pointerId: 2, clientX: 25, clientY: 420 }));
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeTruthy();
  });
});
