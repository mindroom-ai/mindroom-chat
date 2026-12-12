// @vitest-environment jsdom
import { createElement } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import type { DesktopAccessSnapshot } from '../lib/desktopBridge';
import { DesktopMacRelayFeature } from './macPairInvite';

const mocks = vi.hoisted(() => ({
  register: vi.fn(async () => undefined),
  status: vi.fn<() => Promise<{ ok: true; value: DesktopAccessSnapshot }>>(),
  client: {
    getUserId: () => '@person:example.org',
    getHomeserverUrl: () => 'https://example.org',
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => mocks.client as unknown as MatrixClient,
}));
vi.mock('../lib/nativeShell', () => {
  const bridge = { desktopAccess: { status: mocks.status }, onShellEvent: vi.fn() };
  return { desktopBridge: () => bridge, isDesktopAccessAvailable: () => true };
});
vi.mock('./browserPairRelay', () => ({ registerThisMacDevice: mocks.register }));

afterEach(cleanup);

it('waits for helper status and registers the Mac under its computer name rather than a generic name', async () => {
  let reportStatus!: (status: Awaited<ReturnType<typeof mocks.status>>) => void;
  mocks.status.mockReturnValueOnce(
    new Promise((resolve) => {
      reportStatus = resolve;
    })
  );
  render(createElement(DesktopMacRelayFeature));
  expect(mocks.status).toHaveBeenCalledTimes(1);
  expect(mocks.register).not.toHaveBeenCalled();

  reportStatus({
    ok: true,
    value: {
      accounts: {},
      availability: 'available',
      helperRunning: true,
      accountsKnown: true,
      helperError: null,
      helperVersion: '1.2.3',
      permissions: {
        screen_recording: 'unknown',
        accessibility: 'unknown',
        gui_permissions_ready: false,
      },
      relaunchRequired: false,
      browserExtension: null,
      browserExtensionPeer: null,
      computer_name: 'Studio Mac',
      hostname: 'studio.local',
      platform: 'darwin',
    },
  });
  await waitFor(() =>
    expect(mocks.register).toHaveBeenCalledExactlyOnceWith(mocks.client, 'Studio Mac')
  );
});
