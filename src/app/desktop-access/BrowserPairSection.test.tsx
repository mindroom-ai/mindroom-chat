// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render as renderDom,
  screen,
  within,
} from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { ClientConfigProvider, type ClientConfig } from '../config/useClientConfig';
import {
  MAC_APP_BREW_COMMAND,
  MAC_APP_RELEASES_URL,
  resetMacAppDownloadUrlForTests,
} from '../native/macApp';
import type { relayPairToMac } from './browserPairRelay';
import { BrowserPairSection } from './BrowserPairSection';
import type { DesktopPairedComputer } from './desktopPairingProtocol';

const mocks = vi.hoisted(() => ({ relay: vi.fn<typeof relayPairToMac>(), hasMacs: true }));
vi.mock('./browserPairRelay', () => ({
  relayPairToMac: mocks.relay,
  useRegisteredMacDevices: () =>
    mocks.hasMacs
      ? [
          { device_id: 'CHAT_STUDIO', label: 'Studio Mac', updated_at: 1 },
          { device_id: 'CHAT_TRAVEL', label: 'Travel Mac', updated_at: 2 },
          { device_id: 'CHAT_SPARE', label: 'Spare Mac', updated_at: 3 },
        ]
      : [],
}));

afterEach(() => {
  cleanup();
  mocks.hasMacs = true;
  resetMacAppDownloadUrlForTests();
  vi.unstubAllGlobals();
});

const render = (node: ReactElement, config: ClientConfig = {}) =>
  renderDom(node, {
    wrapper: ({ children }) => (
      <ClientConfigProvider value={config}>{children}</ClientConfigProvider>
    ),
  });

const userId = '@alice:example.org';
const mx = { getUserId: () => userId } as MatrixClient;
const agent = { userId: '@mindroom_code:example.org', agentName: 'code', displayName: 'Code' };
const computer = (deviceId: string, pairingUser = userId): DesktopPairedComputer => ({
  device_id: deviceId,
  device_user_id: pairingUser,
  pairing_ref: `pair-${deviceId}`,
  paired_at_ms: 1,
  updated_at_ms: 1,
  label: null,
  hostname: null,
  platform: null,
});
const makeRoster = (...computers: DesktopPairedComputer[]) => ({
  computers,
  disabled: false,
  removeActionFor: () => 'forget' as const,
  onRename: vi.fn(async () => false),
  onRemove: vi.fn(async () => true),
});

it('pauses roster management during relay, refreshes it on success and can pair another Mac', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  mocks.relay.mockImplementationOnce(async (_mx, _device, _id, _name, onState) => {
    onState?.({ phase: 'awaiting_mac', sasCode: '765432' });
    await pending;
    return { deviceId: 'HELPER_STUDIO', deviceEd25519: 'key', multiComputer: true };
  });
  const onPaired = vi.fn();
  render(
    <BrowserPairSection
      mx={mx}
      agent={agent}
      onClose={vi.fn()}
      onRelayTargetChange={vi.fn()}
      onPaired={onPaired}
      roster={makeRoster(computer('HELPER_SPARE'))}
    />
  );

  fireEvent.click(screen.getByRole('button', { name: 'Send to Studio Mac' }));
  expect(screen.getByText('765432')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Forget' })).toHaveProperty('disabled', true);
  expect(onPaired).not.toHaveBeenCalled();

  await act(async () => finish());
  expect(onPaired).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Forget' })).toHaveProperty('disabled', false);
  fireEvent.click(screen.getByRole('button', { name: 'Pair another Mac' }));
  expect(screen.getByRole('button', { name: 'Send to Travel Mac' })).toBeTruthy();
});

it('offers only Done after a legacy relay even when another Mac is registered', async () => {
  mocks.relay.mockResolvedValueOnce({
    deviceId: 'HELPER_STUDIO',
    deviceEd25519: 'key',
    multiComputer: false,
  });
  const onClose = vi.fn();
  render(
    <BrowserPairSection mx={mx} agent={agent} onClose={onClose} onRelayTargetChange={vi.fn()} />
  );

  fireEvent.click(screen.getByRole('button', { name: 'Send to Studio Mac' }));
  const done = await screen.findByRole('button', { name: 'Done' });
  expect(screen.queryByRole('button', { name: 'Pair another Mac' })).toBeNull();
  fireEvent.click(done);
  expect(onClose).toHaveBeenCalledOnce();
});

it('shows a roster mutation error even after a relay failed', async () => {
  mocks.relay.mockRejectedValueOnce(new Error('Relay failed'));
  const props = {
    mx,
    agent,
    roster: makeRoster(computer('HELPER_TRAVEL')),
    onClose: vi.fn(),
    onRelayTargetChange: vi.fn(),
  };
  const { rerender } = render(<BrowserPairSection {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Send to Studio Mac' }));
  expect(await screen.findByText('Relay failed')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Computer name' }), {
    target: { value: 'New name' },
  });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })));
  rerender(<BrowserPairSection {...props} rosterError="Rename failed" />);
  expect(screen.getByText('Rename failed').closest('[role]')?.getAttribute('role')).toBe('alert');
});

it('requires shared eligibility for each relay and preselects the next unused Chat session', async () => {
  for (const deviceId of ['HELPER_STUDIO', 'HELPER_TRAVEL', 'HELPER_SPARE']) {
    mocks.relay.mockResolvedValueOnce({ deviceId, deviceEd25519: 'key', multiComputer: true });
  }
  const props = {
    mx,
    agent,
    requireShared: true as const,
    onClose: vi.fn(),
    onRelayTargetChange: vi.fn(),
  };
  const { rerender } = render(<BrowserPairSection {...props} />);

  expect(screen.getByText('Choose a Mac')).toBeTruthy();
  expect(screen.getByRole('radiogroup', { name: 'Choose a Mac' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Send to Studio Mac' }));
  const first = await screen.findByRole('button', { name: 'Pair another Mac' });
  rerender(<BrowserPairSection {...props} roster={makeRoster(computer('HELPER_STUDIO'))} />);
  fireEvent.click(first);
  expect(screen.getByText('CHAT_TRAVEL').parentElement?.textContent).toBe(
    'Session ID: CHAT_TRAVEL'
  );
  const roster = screen.getByRole('region', { name: 'Paired computers' });
  expect(within(roster).getByText('HELPER_STUDIO')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Send to Travel Mac' }));

  const second = await screen.findByRole('button', { name: 'Pair another Mac' });
  rerender(
    <BrowserPairSection
      {...props}
      roster={makeRoster(computer('HELPER_STUDIO'), computer('HELPER_TRAVEL'))}
    />
  );
  fireEvent.click(second);
  expect(screen.getByRole('radio', { name: 'Spare Mac', checked: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Send to Spare Mac' }));
  await screen.findByText('Code is now paired with Spare Mac.');
  expect(
    mocks.relay.mock.calls
      .slice(-3)
      .map(([, mac, , , , , requireShared]) => [mac.device_id, requireShared])
  ).toEqual([
    ['CHAT_STUDIO', true],
    ['CHAT_TRAVEL', true],
    ['CHAT_SPARE', true],
  ]);
  expect(screen.queryByRole('button', { name: 'Pair another Mac' })).toBeNull();
});

it.each([
  ['https://chat.example.com/download/MindRoom-Chat.dmg', false],
  ['javascript:alert(1)', true],
])(
  'offers the right download without a Mac session or macApp.offer: %s',
  (downloadUrl, publicApp) => {
    mocks.hasMacs = false;
    const fetchReleases = vi.fn(() => new Promise<Response>(() => undefined));
    vi.stubGlobal('fetch', fetchReleases);
    render(
      <BrowserPairSection mx={mx} agent={agent} onClose={vi.fn()} onRelayTargetChange={vi.fn()} />,
      { macApp: { downloadUrl } }
    );

    const download = screen.getByRole('link', { name: 'Download MindRoom Chat for Mac' });
    expect(download.getAttribute('href')).toBe(publicApp ? MAC_APP_RELEASES_URL : downloadUrl);
    if (publicApp) {
      expect(screen.getByText(MAC_APP_BREW_COMMAND)).toBeTruthy();
      expect(screen.getByText('Or install with Homebrew:')).toBeTruthy();
      expect(fetchReleases).toHaveBeenCalledOnce();
    } else {
      expect(screen.queryByText(MAC_APP_BREW_COMMAND)).toBeNull();
      expect(screen.queryByText('Or install with Homebrew:')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Copy command' })).toBeNull();
      expect(fetchReleases).not.toHaveBeenCalled();
    }
  }
);
