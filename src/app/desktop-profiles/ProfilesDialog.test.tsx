// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Provider } from 'jotai';
import type { ReactNode } from 'react';
import {
  DESKTOP_PROFILE_PRESETS,
  type DesktopBridge,
  type DesktopProfilesBridge,
  type DesktopShellEvent,
} from '../lib/desktopBridge';
import { appJotaiStore } from '../lib/state/jotaiStore';
import { installOverlayFocus } from '../lib/overlayFocus';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { SheetFooter } from '../ui/DialogChrome.css';
import { Modal500 } from '../ui/Modal500';
import { desktopProfilesModalAtom, openDesktopProfiles } from './desktopProfilesModal';
import { Sheet } from './ProfilesDialog.css';
import profileStyles from './ProfilesDialog.css.ts?raw';
import ProfilesHost from './ProfilesHost';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap } = await original<typeof import('focus-trap-react')>();
  return {
    FocusTrap: (props: React.ComponentProps<typeof FocusTrap>) => (
      <FocusTrap
        {...props}
        focusTrapOptions={{ ...props.focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  appJotaiStore.set(desktopProfilesModalAtom, null);
});
const preview = 'data:image/png;base64,AA==';
function setup(settings?: ReactNode) {
  const list = vi.fn<DesktopProfilesBridge['list']>().mockResolvedValue({
    ok: true,
    value: {
      profiles: [
        { id: 'default', name: 'Default', running: true, previewDataUrl: preview, preset: 'teal' },
        { id: 'work', name: 'Work', running: false, previewDataUrl: preview, preset: 'violet' },
      ],
      presets: Object.fromEntries(DESKTOP_PROFILE_PRESETS.map((p) => [p, preview])) as Record<
        (typeof DESKTOP_PROFILE_PRESETS)[number],
        string
      >,
    },
  });
  const profiles = {
    currentId: 'default',
    list,
    openAccount: vi
      .fn<DesktopProfilesBridge['openAccount']>()
      .mockResolvedValue({ ok: true, value: undefined }),
    reportAccount: vi
      .fn<DesktopProfilesBridge['reportAccount']>()
      .mockResolvedValue({ ok: true, value: undefined }),
    finishMove: vi
      .fn<DesktopProfilesBridge['finishMove']>()
      .mockResolvedValue({ ok: true, value: undefined }),
    open: vi.fn<DesktopProfilesBridge['open']>().mockResolvedValue({ ok: true, value: undefined }),
    save: vi.fn<DesktopProfilesBridge['save']>().mockResolvedValue({ ok: true, value: 'new' }),
    remove: vi
      .fn<DesktopProfilesBridge['remove']>()
      .mockResolvedValue({ ok: false, code: 'PROFILE_RUNNING' }),
    chooseImage: vi
      .fn<DesktopProfilesBridge['chooseImage']>()
      .mockResolvedValue({ ok: true, value: { stageToken: 'opaque', previewDataUrl: preview } }),
  } satisfies DesktopProfilesBridge;
  const listeners = new Set<Parameters<DesktopBridge['onShellEvent']>[0]>();
  const onShellEvent: DesktopBridge['onShellEvent'] = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const bridge = { onShellEvent } as unknown as DesktopBridge;
  render(
    <Provider store={appJotaiStore}>
      <button type="button">Manage desktop accounts</button>
      {settings}
      <ProfilesHost bridge={bridge} profiles={profiles} />
    </Provider>
  );
  const emit = (event: DesktopShellEvent) => {
    for (const listener of listeners) listener(event);
  };
  return { profiles, emit };
}
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const footer = () =>
  within(
    screen
      .getByRole('dialog', { name: 'Separate apps' })
      .querySelector<HTMLElement>(`.${SheetFooter}`)!
  );
const openProfiles = (opener?: HTMLElement) =>
  act(async () => {
    openDesktopProfiles(opener);
    await import('./ProfilesDialog');
  });

it('opens on demand, keeps live data, and saves a chosen preset or staged image', async () => {
  const { profiles, emit } = setup();
  expect(profiles.list).not.toHaveBeenCalled();
  await openProfiles();
  await screen.findByText('Work');
  expect(screen.getByText('Each separate app has its own icon and accounts.')).toBeTruthy();
  const current = screen.getByText('This app').closest('li')!;
  expect(within(current).getByText('Default')).toBeTruthy();
  expect(within(current).queryByRole('button', { name: 'Open' })).toBeNull();
  await act(async () => {
    fireEvent.click(button('Open'));
  });
  expect(profiles.open).toHaveBeenCalledExactlyOnceWith('work');
  await act(async () => {
    emit({ type: 'profiles-changed' });
  });
  expect(profiles.list).toHaveBeenCalledTimes(2);
  fireEvent.click(button('New separate app'));
  fireEvent.change(screen.getByRole('textbox', { name: 'App name' }), {
    target: { value: 'Personal' },
  });
  const swatches = screen.getByRole('radiogroup');
  expect(within(swatches).getAllByRole('radio')).toHaveLength(6);
  fireEvent.click(within(swatches).getByRole('radio', { name: 'Cobalt' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Open on launch' }));
  await act(() => fireEvent.click(button('Save')));
  expect(profiles.save).toHaveBeenCalledWith({
    name: 'Personal',
    icon: { preset: 'cobalt' },
    openOnLaunch: true,
  });
  fireEvent.click(within(current).getByRole('button', { name: 'Edit' }));
  expect(screen.queryByRole('checkbox')).toBeNull();
  await act(() => fireEvent.click(button('Choose image…')));
  await act(() => fireEvent.click(button('Save')));
  expect(profiles.save).toHaveBeenLastCalledWith({
    id: 'default',
    icon: { stageToken: 'opaque' },
  });
  await act(() => fireEvent.click(button('Close')));
});

it('focuses the name when opening an editor and Cancel when confirming deletion', async () => {
  setup();
  await openProfiles();
  await screen.findByText('Work');

  const name = () => screen.getByRole('textbox', { name: 'App name' });
  const actions = () =>
    footer()
      .getAllByRole('button')
      .map((item) => item.textContent);
  expect(actions()).toEqual(['New separate app']);
  fireEvent.click(button('New separate app'));
  expect(document.activeElement).toBe(name());
  expect(actions()).toEqual(['Cancel', 'Save']);
  expect(screen.queryByRole('button', { name: 'New separate app' })).toBeNull();
  // The external default submit button still belongs to the editor for native Enter submission.
  const form = name().closest('form');
  expect(form).not.toBeNull();
  expect(button('Save').form).toBe(form);

  const edit = screen.getAllByRole('button', { name: 'Edit' })[1]!;
  edit.focus();
  fireEvent.click(edit);
  expect(document.activeElement).toBe(name());
  expect(actions()).toEqual(['Delete', 'Cancel', 'Save']);

  fireEvent.click(button('Delete'));
  expect(document.activeElement).toBe(button('Cancel'));
  expect(actions()).toEqual(['Cancel', 'Delete']);
  expect(screen.queryByRole('button', { name: 'New separate app' })).toBeNull();

  fireEvent.click(button('Cancel'));
  expect(actions()).toEqual(['New separate app']);
});

it('selects and moves focus between presets with wrapping and RTL arrow keys', async () => {
  setup();
  await openProfiles();
  await screen.findByText('Work');
  fireEvent.click(button('New separate app'));
  const group = screen.getByRole('radiogroup');
  const radios = within(group).getAllByRole('radio');
  const selected = () => within(group).getByRole('radio', { checked: true });
  expect(selected()).toBe(radios[0]);
  selected().focus();

  const move = (key: string, index: number) => {
    fireEvent.keyDown(selected(), { key });
    expect(document.activeElement).toBe(radios[index]);
    expect(selected()).toBe(radios[index]);
    expect(radios.filter((radio) => radio.tabIndex === 0)).toEqual([radios[index]]);
  };
  move('ArrowLeft', 5);
  move('ArrowDown', 0);
  group.style.direction = 'rtl';
  move('ArrowLeft', 1);
  move('ArrowRight', 0);
  move('ArrowUp', 5);
  move('Home', 0);
  move('End', 5);
});

it('uses separate rings for a selected preset and keyboard focus', () => {
  // Vitest does not emit vanilla-extract CSS, so check that the two states style different properties.
  const swatch = profileStyles.split('export const Swatch = style(')[1];
  const checked = swatch?.match(/&\[aria-checked="true"\]'\s*:\s*\{([\s\S]*?)\},/)?.[1];
  const focused = swatch?.match(/&:focus-visible'\s*:\s*\{([\s\S]*?)\},/)?.[1];
  expect(checked).toContain('boxShadow:');
  expect(checked).not.toContain('outline:');
  expect(focused).toContain('outline:');
  expect(focused).toContain('outlineOffset:');
});

it('reserves the title bar and safe-area space for the profile sheet', async () => {
  setup();
  await openProfiles();
  expect(
    screen.getByRole('dialog', { name: 'Separate apps' }).querySelector(`.${Sheet}`)
  ).toBeTruthy();
  const sheet = profileStyles.split('export const Sheet = style(')[1]?.split('export const ')[0];
  expect(sheet).toContain(
    "marginBlockStart: 'var(--app-inset-top, env(safe-area-inset-top, 0px))'"
  );
  expect(sheet).toContain("marginBlockEnd: 'env(safe-area-inset-bottom, 0px)'");
  expect(sheet).toContain(
    'calc(100dvb - 2rem - var(--app-inset-top, env(safe-area-inset-top, 0px)) - env(safe-area-inset-bottom, 0px))'
  );
});

it('keeps Settings open when using Profiles in a narrow desktop window', async () => {
  vi.stubGlobal('innerWidth', 700);
  const requestClose = vi.fn();
  setup(
    <ScreenSizeProvider value={ScreenSize.Mobile}>
      <Modal500 requestClose={requestClose}>
        <h2>Settings</h2>
        <button type="button">Settings action</button>
      </Modal500>
    </ScreenSizeProvider>
  );
  await openProfiles();
  await screen.findByText('Work');
  const create = button('New separate app');
  fireEvent.pointerDown(create, { pointerType: 'mouse' });
  fireEvent.mouseDown(create);
  fireEvent.pointerUp(create, { pointerType: 'mouse' });
  fireEvent.mouseUp(create);
  fireEvent.click(create);

  expect(requestClose).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
  expect(screen.getByRole('textbox', { name: 'App name' })).toBeTruthy();
});

it('returns focus to the explicit opener rather than the control focused on lazy mount', async () => {
  setup(<button type="button">Another control</button>);
  const stop = installOverlayFocus();
  const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue({
    length: 1,
  } as DOMRectList);
  try {
    const opener = button('Manage desktop accounts');
    const other = button('Another control');
    other.focus();
    expect(document.activeElement).toBe(other);
    await openProfiles(opener);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('dialog')));
    fireEvent.click(button('Close'));
    await waitFor(() => expect(document.activeElement).toBe(opener));
  } finally {
    rects.mockRestore();
    stop();
  }
});

it('keeps a save failure beside the pinned actions', async () => {
  const { profiles } = setup();
  profiles.save.mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR' });
  await openProfiles();
  await screen.findByText('Work');
  fireEvent.click(button('New separate app'));
  fireEvent.change(screen.getByRole('textbox', { name: 'App name' }), {
    target: { value: 'Personal' },
  });
  await act(() => fireEvent.click(button('Save')));
  expect(footer().getByRole('alert').textContent).toBe(
    'Could not complete the separate app action. Try again.'
  );
});

it('confirms deletion inline and keeps a running-profile rejection through list refreshes', async () => {
  const { profiles, emit } = setup();
  await openProfiles();
  await screen.findByText('Work');
  fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[1]!);
  fireEvent.click(button('Delete'));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(
    screen.getByText('Delete Work and its local accounts and data from this device?')
  ).toBeTruthy();
  expect(profiles.remove).not.toHaveBeenCalled();
  await act(() => fireEvent.click(button('Delete')));
  expect(profiles.remove).toHaveBeenCalledExactlyOnceWith('work');
  profiles.list.mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR' });
  for (let i = 0; i < 2; i += 1) {
    await act(async () => {
      emit({ type: 'profiles-changed' });
    });
    expect(footer().getByRole('alert').textContent).toBe('Close this app before deleting it.');
  }
  await act(() => fireEvent.click(button('Close')));
});

it('clears the list error when a profiles-changed refresh succeeds', async () => {
  const { profiles, emit } = setup();
  profiles.list.mockRejectedValueOnce(new Error('Registry temporarily unavailable'));
  await openProfiles();
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Could not complete the separate app action. Try again.'
  );
  await act(async () => {
    emit({ type: 'profiles-changed' });
  });
  expect(screen.getByText('Work')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});
