// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import type { relayPairToMac } from './browserPairRelay';
import { BrowserPairSection } from './BrowserPairSection';

const mocks = vi.hoisted(() => ({ relay: vi.fn<typeof relayPairToMac>() }));
vi.mock('./browserPairRelay', () => ({
  relayPairToMac: mocks.relay,
  useRegisteredMacDevices: () => [
    { device_id: 'CHAT_STUDIO', label: 'Studio Mac', updated_at: 1 },
    { device_id: 'CHAT_TRAVEL', label: 'Travel Mac', updated_at: 2 },
  ],
}));
vi.mock('../native/macApp', () => ({ useMacAppDownloadUrl: () => '' }));

afterEach(cleanup);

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
      mx={{} as MatrixClient}
      agent={{ userId: '@mindroom_code:example.org', agentName: 'code', displayName: 'Code' }}
      onClose={vi.fn()}
      onRelayTargetChange={vi.fn()}
      onPaired={onPaired}
      renderRoster={(relayBusy) => (
        <button type="button" disabled={relayBusy}>
          Forget
        </button>
      )}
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
  fireEvent.click(screen.getByRole('radio', { name: 'Travel Mac' }));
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
    <BrowserPairSection
      mx={{} as MatrixClient}
      agent={{ userId: '@mindroom_code:example.org', agentName: 'code', displayName: 'Code' }}
      onClose={onClose}
      onRelayTargetChange={vi.fn()}
    />
  );

  fireEvent.click(screen.getByRole('button', { name: 'Send to Studio Mac' }));
  const done = await screen.findByRole('button', { name: 'Done' });
  expect(screen.queryByRole('button', { name: 'Pair another Mac' })).toBeNull();
  fireEvent.click(done);
  expect(onClose).toHaveBeenCalledOnce();
});
