// @vitest-environment jsdom
import { use, type ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider, atom, createStore, useAtomValue } from 'jotai';
import { MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  CaptureView,
  MeetingCaptureControls,
} from '../calls/transcription/meetingCaptureState';
import { ClientConfigProvider } from '../config/useClientConfig';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { AutoDiscoveryInfoProvider } from '../matrix/hooks/useAutoDiscoveryInfo';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import {
  settingsModalAtom,
  stepBackSettings,
  type SettingsModalState,
} from '../navigation/settingsModal';
import { settingsAtom } from '../preferences/settings';
import { CheckedMessageLink } from '../rich-text/CheckedMessageLink';
import { DestinationRoute } from '../navigation/DestinationRoute';
import { createUnsavedAnswers } from '../navigation/unsavedMessageAnswers';
import { DestinationNavigatorProvider } from '../shell/DestinationNavigatorProvider';
import { SettingsModalRenderer } from './SettingsModalRenderer';

const thisMacChunk = vi.hoisted(() => ({ pending: undefined as Promise<void> | undefined }));
vi.mock(import('./pages/ThisMac'), async (original) => {
  const { ThisMac } = await original();
  return {
    ThisMac: () => {
      if (thisMacChunk.pending) use(thisMacChunk.pending);
      return <ThisMac />;
    },
  };
});

const supportedAtom = atom(false);
const controller: MeetingCaptureControls = {
  start: vi.fn(),
  control: vi.fn(),
  permission: vi.fn(),
  open: vi.fn(),
};
vi.mock(import('../calls/transcription/meetingCaptureState'), async (original) => ({
  ...(await original()),
  useMeetingCapture: () => {
    const supported = useAtomValue(supportedAtom);
    const state: CaptureView = {
      status: {
        supported,
        watcherEnabled: false,
        permissions: { microphone: 'granted', systemAudio: 'granted' },
      },
      pending: false,
      finishing: false,
      gap: false,
    };
    return { state, controller };
  },
}));
vi.unmock('../ui/glass/GlassPrimitives');
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap } = await original<typeof import('focus-trap-react')>();
  return {
    FocusTrap: (props: ComponentProps<typeof FocusTrap>) => (
      <FocusTrap
        {...props}
        focusTrapOptions={{ ...props.focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

const scrollIntoView = vi.fn();
beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  vi.stubGlobal('CSS', { escape: (value: string) => value });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  scrollIntoView.mockClear();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

function openSettings({
  desktopAccess = false,
  supported = false,
  route,
  request = {},
  mobile = false,
  messageLink,
  store = createStore(),
}: {
  desktopAccess?: boolean;
  supported?: boolean;
  route?: string;
  request?: SettingsModalState;
  mobile?: boolean;
  messageLink?: string;
  store?: ReturnType<typeof createStore>;
} = {}) {
  vi.stubGlobal('mindroomDesktop', {
    meetingCapture: {},
    ...(desktopAccess && { desktopAccess: {} }),
  });
  const baseUrl = 'https://test.invalid';
  const client = new MatrixClient({ baseUrl, userId: '@test:test.invalid' });
  store.set(supportedAtom, supported);
  if (!route && !messageLink) store.set(settingsModalAtom, request);
  render(
    <Provider store={store}>
      <ClientConfigProvider value={{}}>
        <MatrixClientProvider value={client}>
          <AutoDiscoveryInfoProvider value={{ 'm.homeserver': { base_url: baseUrl } }}>
            <ScreenSizeProvider value={mobile ? ScreenSize.Mobile : ScreenSize.Desktop}>
              <MemoryRouter initialEntries={[route ?? '/']}>
                <DestinationNavigatorProvider unsavedAnswers={createUnsavedAnswers()}>
                  <Routes>
                    <Route path="/settings/:page" element={<DestinationRoute />} />
                    <Route path="*" element={null} />
                  </Routes>
                  {messageLink && (
                    <CheckedMessageLink href={messageLink}>Open this setting</CheckedMessageLink>
                  )}
                  <SettingsModalRenderer />
                </DestinationNavigatorProvider>
              </MemoryRouter>
            </ScreenSizeProvider>
          </AutoDiscoveryInfoProvider>
        </MatrixClientProvider>
      </ClientConfigProvider>
    </Provider>
  );
  return () => act(() => store.set(supportedAtom, true));
}

const thisMac = () => screen.queryByRole('heading', { name: 'This Mac' });
const search = (value: string) =>
  fireEvent.change(screen.getByRole('combobox'), { target: { value } });

async function expectRevealedMeetingDetection() {
  const toggle = await screen.findByRole('switch', { name: 'Offer to transcribe meetings' });
  const tile = toggle.closest('[data-setting-id="meetingDetection"]');
  expect(thisMac()).toBeTruthy();
  await waitFor(() => {
    expect(tile?.hasAttribute('data-settings-highlight')).toBe(true);
    expect(document.activeElement).toBe(toggle);
    expect(scrollIntoView.mock.contexts).toContain(tile);
  });
}

it('keeps phone Settings usable while This Mac loads, then reveals the initial setting', async () => {
  let finishLoading: () => void = () => undefined;
  let back: HTMLElement;
  thisMacChunk.pending = new Promise<void>((resolve) => {
    finishLoading = resolve;
  });
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    openSettings({
      mobile: true,
      supported: true,
      request: { initialPage: 'thisMac', initialSetting: 'meetingDetection' },
    });
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
    back = screen.getByRole('button', { name: 'Back' });
    expect(screen.queryByRole('switch', { name: 'Offer to transcribe meetings' })).toBeNull();
    act(() => {
      vi.advanceTimersByTime(2100);
    });
    vi.useRealTimers();
  } finally {
    finishLoading();
    thisMacChunk.pending = undefined;
  }
  await expectRevealedMeetingDetection();
  expect(screen.getByRole('button', { name: 'Back' })).toBe(back);
});

it('loads the lazy This Mac page and reveals Meeting detection from Settings search', async () => {
  openSettings({ supported: true });
  search('detect call');
  fireEvent.click(screen.getByRole('option', { name: /Offer to transcribe meetings.*This Mac/ }));
  await expectRevealedMeetingDetection();
});

it.each([
  { desktopAccess: false, supported: false },
  { desktopAccess: true, supported: false },
  { desktopAccess: false, supported: true },
  { desktopAccess: true, supported: true },
])(
  'shows the This Mac menu entry only with a desktop capability: %o',
  ({ desktopAccess, supported }) => {
    openSettings({ desktopAccess, supported });
    expect(Boolean(screen.queryByRole('button', { name: 'This Mac' }))).toBe(
      desktopAccess || supported
    );
  }
);

it.each(['thisMac', 'mac'])(
  'honors /settings/%s after cold meeting support discovery',
  async (page) => {
    const discover = openSettings({ route: `/settings/${page}` });
    expect(screen.getByRole('heading', { name: 'Appearance' })).toBeTruthy();
    discover();
    expect(await screen.findByText('Meeting detection')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'This Mac' })).toBeTruthy();
    expect(screen.queryByText('Mac Computer Access')).toBeNull();
  }
);

it('reveals an initial setting even after the fallback page has stopped looking for it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const discover = openSettings({
    request: { initialPage: 'thisMac', initialSetting: 'meetingDetection' },
  });
  expect(screen.getByRole('heading', { name: 'Appearance' })).toBeTruthy();
  act(() => {
    vi.advanceTimersByTime(2100);
  });
  vi.useRealTimers();
  discover();
  await expectRevealedMeetingDetection();
});

it.each(['menu', 'search', 'mobile back'])(
  'does not override navigation via %s on late discovery',
  (choice) => {
    const mobile = choice === 'mobile back';
    const discover = openSettings({ route: '/settings/thisMac', mobile });
    if (mobile) act(() => expect(stepBackSettings()).toBe(true));
    else if (choice === 'search') {
      search('Media compression');
      fireEvent.click(screen.getByRole('option', { name: /^Media compression/ }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Chats' }));
    }
    discover();
    expect(thisMac()).toBeNull();
    if (mobile) expect(screen.getByRole('button', { name: 'This Mac' })).toBeTruthy();
    else expect(screen.getByRole('heading', { name: 'Chats' })).toBeTruthy();
  }
);

it('does not apply a pending This Mac link after the user edits and clears search', () => {
  const discover = openSettings({ route: '/settings/thisMac' });
  search('Media compression');
  search('');
  discover();
  expect(screen.getByRole('heading', { name: 'Appearance' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'This Mac' })).toBeTruthy();
});

it('opens an Advanced tile only on message link activation, without changing its value', async () => {
  const store = createStore();
  openSettings({ messageLink: 'mindroom://ui/settings/appearance?setting=messageSpacing', store });
  const before = store.get(settingsAtom);
  expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: 'Open this setting' }));
  const dialog = await screen.findByRole('dialog', { name: 'Settings' });
  await waitFor(() =>
    expect(
      dialog.querySelector('[data-setting-id="messageSpacing"][data-settings-highlight]')
    ).not.toBeNull()
  );
  const focused = document.activeElement;
  expect(focused?.closest('[data-setting-id]')?.getAttribute('data-setting-id')).toBe(
    'messageSpacing'
  );
  expect(store.get(settingsAtom)).toEqual(before);
});
