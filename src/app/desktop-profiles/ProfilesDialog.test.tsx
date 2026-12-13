// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Provider } from 'jotai';
import {
  DESKTOP_PROFILE_PRESETS,
  type DesktopBridge,
  type DesktopProfilesBridge,
  type DesktopShellEvent,
} from '../lib/desktopBridge';
import { appJotaiStore } from '../lib/state/jotaiStore';
import { desktopProfilesModalAtom, openDesktopProfiles } from './desktopProfilesModal';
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
  appJotaiStore.set(desktopProfilesModalAtom, null);
});
const preview = 'data:image/png;base64,AA==';
function setup() {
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
      <ProfilesHost bridge={bridge} profiles={profiles} />
    </Provider>
  );
  const emit = (event: DesktopShellEvent) => {
    for (const listener of listeners) listener(event);
  };
  return { profiles, emit };
}
const button = (name: string) => screen.getByRole('button', { name });

it('opens on demand, keeps live data, and saves a chosen preset or staged image', async () => {
  const { profiles, emit } = setup();
  expect(profiles.list).not.toHaveBeenCalled();
  await act(async () => {
    openDesktopProfiles();
  });
  await screen.findByText('Work');
  expect(
    screen.getByText('Each profile opens a separate app with its own icon and accounts.')
  ).toBeTruthy();
  const current = screen.getByText('Current').closest('li')!;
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
  fireEvent.click(button('New profile'));
  fireEvent.change(screen.getByRole('textbox', { name: 'Profile name' }), {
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
  await act(async () => {
    openDesktopProfiles();
  });
  await screen.findByText('Work');

  const name = () => screen.getByRole('textbox', { name: 'Profile name' });
  fireEvent.click(button('New profile'));
  expect(document.activeElement).toBe(name());

  const edit = screen.getAllByRole('button', { name: 'Edit' })[1]!;
  edit.focus();
  fireEvent.click(edit);
  expect(document.activeElement).toBe(name());

  fireEvent.click(button('Delete'));
  expect(document.activeElement).toBe(button('Cancel'));
});

it('confirms deletion inline and keeps a running-profile rejection through list refreshes', async () => {
  const { profiles, emit } = setup();
  await act(async () => {
    openDesktopProfiles();
  });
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
    expect(screen.getByRole('alert').textContent).toBe('Close this profile before deleting it.');
  }
  await act(() => fireEvent.click(button('Close')));
});

it('clears the list error when a profiles-changed refresh succeeds', async () => {
  const { profiles, emit } = setup();
  profiles.list.mockRejectedValueOnce(new Error('Registry temporarily unavailable'));
  await act(async () => {
    openDesktopProfiles();
  });
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Could not complete the profile action. Try again.'
  );
  await act(async () => {
    emit({ type: 'profiles-changed' });
  });
  expect(screen.getByText('Work')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});
