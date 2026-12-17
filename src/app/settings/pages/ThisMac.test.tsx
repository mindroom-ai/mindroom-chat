// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../../config/useClientConfig';
import {
  activeDesktopAccountKey,
  useDesktopAccessSnapshot,
} from '../../desktop-access/desktopAccessController';
import { PermissionsRow } from '../../desktop-access/PermissionsRow';
import type { DesktopAccessBridge, DesktopAccessSnapshot } from '../../lib/desktopBridge';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { createSessionId } from '../../matrix/session/sessions';
import {
  clearMeetingDetectionStore,
  getMeetingDetectionAtom,
} from '../../preferences/meetingDetection';
import '../../ui/__tests__/kitSetup';
import { ThisMac } from './ThisMac';

const capture = vi.hoisted(() => ({ supported: false, permission: vi.fn() }));
vi.mock(import('../../calls/transcription/meetingCaptureState'), async (original) => ({
  ...(await original()),
  useMeetingCapture: () => ({
    state: {
      status: {
        supported: capture.supported,
        watcherEnabled: false,
        permissions: { microphone: 'denied', systemAudio: 'granted' },
      },
      pending: false,
      finishing: false,
      gap: false,
    },
    controller: { start: vi.fn(), control: vi.fn(), permission: capture.permission, open: vi.fn() },
  }),
}));
vi.mock(import('../../desktop-access/desktopAccessController'), async (original) => {
  const actual = await original();
  return {
    ...actual,
    activeDesktopAccountKey: vi.fn(actual.activeDesktopAccountKey),
    useDesktopAccessSnapshot: vi.fn(actual.useDesktopAccessSnapshot),
  };
});
vi.mock(import('../../desktop-access/PermissionsRow'), async (original) => ({
  PermissionsRow: vi.fn((await original()).PermissionsRow),
}));

const mx = createClient({ baseUrl: 'https://example.org', userId: '@test:example.org' });
const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
const available: DesktopAccessSnapshot = {
  accounts: {},
  accountsKnown: true,
  availability: 'available',
  helperRunning: true,
  helperError: null,
  helperVersion: null,
  permissions: {
    accessibility: 'granted',
    screen_recording: 'granted',
    gui_permissions_ready: true,
  },
  relaunchRequired: false,
  browserExtension: null,
  browserExtensionPeer: null,
};
const access = (snapshot = available) =>
  vi.fn<DesktopAccessBridge['status']>().mockResolvedValue({ ok: true, value: snapshot });

function open(supported: boolean, status?: DesktopAccessBridge['status']) {
  capture.supported = supported;
  vi.stubGlobal('mindroomDesktop', {
    meetingCapture: {},
    ...(status && { desktopAccess: { status } }),
    onShellEvent: vi.fn(),
  });
  const store = createStore();
  render(
    <Provider store={store}>
      <ClientConfigProvider value={{}}>
        <MatrixClientProvider value={mx}>
          <ThisMac />
        </MatrixClientProvider>
      </ClientConfigProvider>
    </Provider>
  );
  return store;
}

afterEach(() => {
  clearMeetingDetectionStore(sessionId);
  vi.clearAllMocks();
});

const toggleLabel = 'Offer to transcribe meetings';

it('shows only Meeting detection when the desktop access bridge is missing', () => {
  open(true);
  expect(screen.getByText('Meeting detection')).toBeTruthy();
  expect(screen.getByRole('switch', { name: toggleLabel })).toBeTruthy();
  expect(screen.queryByText('Mac Computer Access')).toBeNull();
  expect(activeDesktopAccountKey).not.toHaveBeenCalled();
  expect(useDesktopAccessSnapshot).not.toHaveBeenCalled();
  expect(PermissionsRow).not.toHaveBeenCalled();
});

it.each([false, true])(
  'keeps Computer Access when available (meeting support: %s)',
  async (supported) => {
    const status = access();
    open(supported, status);
    expect(await screen.findByText('Accessibility')).toBeTruthy();
    expect(screen.getByText('Mac Computer Access')).toBeTruthy();
    expect(Boolean(screen.queryByText('Meeting detection'))).toBe(supported);
    expect(Boolean(screen.queryByRole('switch', { name: toggleLabel }))).toBe(supported);
  }
);

it('places Meeting detection before Computer Access rows added by the snapshot', async () => {
  open(true, access());
  const toggle = screen.getByRole('switch', { name: toggleLabel });
  const permission = await screen.findByText('Accessibility');
  expect(
    toggle.compareDocumentPosition(permission) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
});

it.each(['unavailable snapshot', 'load error'])(
  'keeps Meeting detection working after a Computer Access %s',
  async (failure) => {
    const status =
      failure === 'load error'
        ? access().mockRejectedValue(new Error('Could not read Computer Access'))
        : access({
            ...available,
            availability: 'helper_missing',
            helperError: 'Computer Access helper unavailable',
          });
    const store = open(true, status);
    expect(
      await screen.findByText(
        failure === 'load error'
          ? 'Could not read Computer Access'
          : 'Computer Access helper unavailable'
      )
    ).toBeTruthy();
    const toggle = screen.getByRole('switch', { name: toggleLabel });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(store.get(getMeetingDetectionAtom(sessionId)).enabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Open System Settings' }));
    expect(capture.permission).toHaveBeenCalledWith('microphone');
  }
);
