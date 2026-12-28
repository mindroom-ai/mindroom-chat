import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import type { ScopedDesktopAccess } from '../lib/desktopAccessStatus';
import { withTestAccount } from '../lib/desktopAccessTestFixtures';
// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { Provider, createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../lib/desktopAccountKey';
import type {
  DesktopAccessBridge,
  DesktopAccessControllerConfig,
  DesktopAccessSnapshot,
  DesktopBridge,
  DesktopShellEvent,
  InstalledMacApp,
} from '../lib/desktopBridge';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MAC_APP_BREW_COMMAND, MAC_APP_RELEASES_URL } from '../native/macApp';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';
import { settingsModalAtom } from '../navigation/settingsModal';
import { notifyLocalMindroomConnectionsChanged } from '../local-mindroom/provisioning';
import { clearAgentOwnershipCache } from './agentOwnership';
import type {
  DesktopComputersResult,
  DesktopPairedComputer,
  MacDeviceEntry,
} from './desktopPairingProtocol';
import type {
  confirmAgentPairing,
  listAgentPairedComputers,
  requestAgentSetupOffer,
} from './desktopOlmTransport';
import type { relayPairToMac } from './browserPairRelay';
import type { disconnectAgentFromThisMac } from './desktopComputerManagement';
import type { IncomingPairInvite } from './macPairInvite';

const mocks = vi.hoisted(() => ({
  useRealTrap: false,
  trapOptions: undefined as React.ComponentProps<typeof FocusTrap>['focusTrapOptions'],
  bridge: undefined as DesktopBridge | undefined,
  shellListeners: new Set<(event: DesktopShellEvent) => void>(),
  mx: undefined as unknown as MatrixClient,
  pairAgentOnThisMac: vi.fn(),
  disconnectAgentFromThisMac: vi.fn<typeof disconnectAgentFromThisMac>(),
  requestAgentSetupOffer: vi.fn<typeof requestAgentSetupOffer>(),
  confirmAgentPairing: vi.fn<typeof confirmAgentPairing>(),
  listAgentPairedComputers: vi.fn<typeof listAgentPairedComputers>(),
  agentComputerCapability: vi.fn<() => 'legacy' | 'multi' | 'unknown'>(),
  disconnectAgentComputer: vi.fn(),
  exchangeOverOlm: vi.fn(),
  forgetRemoteAgentComputer: vi.fn(),
  renameAgentComputerPairing: vi.fn(),
  macDevices: [] as MacDeviceEntry[],
  relayPairToMac: vi.fn<typeof relayPairToMac>(),
  approveIncomingPairInvite: vi.fn(),
  declineIncomingPairInvite: vi.fn(),
  downloadUrl: 'https://github.com/mindroom-ai/mindroom-chat/releases',
  copyToClipboard: vi.fn(async () => true),
}));

vi.mock('focus-trap-react', async (importOriginal) => {
  const { FocusTrap: RealFocusTrap } = await importOriginal<typeof import('focus-trap-react')>();
  return {
    FocusTrap: (props: React.ComponentProps<typeof FocusTrap>) => {
      mocks.trapOptions = props.focusTrapOptions;
      return mocks.useRealTrap ? (
        <RealFocusTrap
          {...props}
          focusTrapOptions={{
            ...props.focusTrapOptions,
            delayInitialFocus: false,
            tabbableOptions: { displayCheck: 'none' },
          }}
        />
      ) : (
        props.children
      );
    },
  };
});

vi.mock('../lib/nativeShell', () => ({
  desktopBridge: () => mocks.bridge,
  isDesktopAccessAvailable: () => Boolean(mocks.bridge?.desktopAccess),
}));

vi.mock('../lib/dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/dom')>();
  return { ...actual, copyToClipboard: mocks.copyToClipboard };
});

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => mocks.mx,
}));

vi.mock('../native/macApp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../native/macApp')>();
  return { ...actual, useMacAppDownloadUrl: () => mocks.downloadUrl };
});

vi.mock('./desktopAccessController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./desktopAccessController')>();
  return {
    ...actual,
    pairAgentOnThisMac: mocks.pairAgentOnThisMac,
  };
});

vi.mock('./desktopComputerManagement', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./desktopComputerManagement')>()),
  disconnectAgentFromThisMac: mocks.disconnectAgentFromThisMac,
  forgetRemoteAgentComputer: mocks.forgetRemoteAgentComputer,
  renameAgentComputerPairing: mocks.renameAgentComputerPairing,
}));

vi.mock('./desktopOlmTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./desktopOlmTransport')>()),
  requestAgentSetupOffer: mocks.requestAgentSetupOffer,
  confirmAgentPairing: mocks.confirmAgentPairing,
  listAgentPairedComputers: mocks.listAgentPairedComputers,
  agentComputerCapability: mocks.agentComputerCapability,
  disconnectAgentComputer: mocks.disconnectAgentComputer,
  exchangeOverOlm: mocks.exchangeOverOlm,
}));

vi.mock('./browserPairRelay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./browserPairRelay')>();
  return {
    ...actual,
    useRegisteredMacDevices: () => mocks.macDevices,
    relayPairToMac: mocks.relayPairToMac,
  };
});

vi.mock('./macPairInvite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./macPairInvite')>();
  return {
    ...actual,
    approveIncomingPairInvite: mocks.approveIncomingPairInvite,
    declineIncomingPairInvite: mocks.declineIncomingPairInvite,
  };
});

import { findPairedController, resolveRoomAgents } from './desktopAccessHelpers';
import { ChooseLimitsForm } from './ChooseLimitsForm';
import { DesktopComputerMutationError } from './desktopComputerManagement';
import { DesktopAccessModalRenderer } from './DesktopAccessModal';
import { DesktopAccessModalContent as DesktopAccessModal } from './DesktopAccessModalContent';
import { IncomingPairInviteModal } from './IncomingPairInviteModal';
import { incomingPairInviteAtom } from './macPairInvite';
import * as css from './desktopAccess.css';

const ACCOUNT_KEY = desktopAccountKey('https://matrix.example.org', '@alice:example.org');
const SHARED_VIEWER = '@alice:mindroom.chat';
const SHARED_DISCLOSURE =
  'An external operator runs this shared agent. Allow access only if you trust the operator.';
const approvalSummary = () => screen.getByRole('dialog').querySelector('[data-approval-summary]');
const approvalField = (field: string) =>
  approvalSummary()?.querySelector(`[data-approval-field="${field}"]`);

type SnapshotOverrides = {
  userId?: string;
  accessibility?: 'granted' | 'missing' | 'unknown';
  screenRecording?: 'granted' | 'missing' | 'unknown';
  relaunchRequired?: boolean;
  enabled?: boolean;
  controllers?: DesktopAccessControllerConfig[];
  consent?: ScopedDesktopAccess['consent'];
  allowedAppIds?: string[];
  fileRoots?: string[];
  shellEnabled?: boolean;
  shellReady?: boolean;
  bridgeState?: 'stopped' | 'observe_only' | 'control' | 'stopping' | 'faulted';
  browserConfigured?: boolean;
};

const makeSnapshot = (overrides: SnapshotOverrides = {}): ScopedDesktopAccess => {
  const accessibility = overrides.accessibility ?? 'missing';
  const screenRecording = overrides.screenRecording ?? 'missing';
  const guiPermissionsReady = accessibility === 'granted' && screenRecording === 'granted';
  const shellEnabled = overrides.shellEnabled ?? true;
  const shellReady = overrides.shellReady ?? shellEnabled;
  return withTestAccount({
    availability: 'available',
    helperRunning: true,
    accountsKnown: true,
    helperError: null,
    helperVersion: '1.2.3',
    browserExtensionPeer: null,
    status: {
      config: {
        state: 'ready',
        revision: 1,
        enabled: overrides.enabled ?? true,
        controllers: (overrides.controllers ?? []).map((ctrl) => ({
          pairing_id: 'pair-default',
          ...ctrl,
        })),
        allowed_app_ids: overrides.allowedAppIds ?? ['primary-screen'],
        file_roots: overrides.fileRoots ?? [],
        shell_enabled: shellEnabled,
      },
      pairing: {
        state: 'ready',
        session_state: 'ready',
        homeserver: 'https://matrix.example.org',
        user_id: overrides.userId ?? '@alice:example.org',
        device_id: 'HELPERDEV',
      },

      bridge: {
        state: overrides.bridgeState ?? 'control',
        active_action: null,
        last_error: null,
      },
      authority: {
        control_available: (overrides.bridgeState ?? 'control') === 'control',
        lease_remaining_seconds: 0,
        control_scope: 'computer',
        controllers:
          (overrides.bridgeState ?? 'control') === 'control'
            ? Object.fromEntries(
                Object.keys(overrides.consent ?? {}).map((key) => [
                  key,
                  {
                    control_available: true,
                    lease_remaining_seconds: 0,
                    control_scope: 'computer',
                  },
                ])
              )
            : {},
      },
      shell: {
        enabled: shellEnabled,
        ready: shellReady,
        pending: null,
        auto_approve_remaining_seconds: 0,
        auto_approve_until_revoked: false,
        active_request_id: null,
        handles: [],
        controllers: {},
      },
      ...(overrides.browserConfigured === undefined
        ? {}
        : {
            browser: {
              configured: overrides.browserConfigured,
              mode: 'extension',
              cdp_url: null,
              allow_loopback: false,
              executable_path: null,
              user_data_dir: null,
              runtime: 'available',
              extension: overrides.browserConfigured ? 'disconnected' : 'disabled',
              reconnect_token_configured: false,
              last_error: null,
              stable_targeting: false,
            },
          }),
    },
    consent: overrides.consent ?? {},
    permissions: {
      accessibility,
      screen_recording: screenRecording,
      gui_permissions_ready: guiPermissionsReady,
    },
    relaunchRequired: overrides.relaunchRequired ?? false,
    browserExtension: null,
  });
};

const withOtherGuiAccount = (
  snapshot: ScopedDesktopAccess,
  controller: DesktopAccessControllerConfig
) => {
  const other = makeSnapshot({ userId: '@other:example.org', controllers: [controller] });
  return { ...snapshot, accounts: { ...snapshot.accounts, ...other.accounts } };
};

const makeDesktopAccessMock = (
  initialSnapshot: DesktopAccessSnapshot,
  installedApps: InstalledMacApp[] = [
    { bundleId: 'com.apple.Safari', name: 'Safari', path: '/Applications/Safari.app' },
    {
      bundleId: 'com.apple.Terminal',
      name: 'Terminal',
      path: '/System/Applications/Utilities/Terminal.app',
    },
  ]
) => {
  const access: DesktopAccessBridge = {
    status: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    beginSetup: vi.fn(async () => ({ ok: true as const, value: undefined })),
    login: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    pair: vi.fn(),
    abortSetup: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    finishSetup: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    updateLimits: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    removeController: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    revokeAccount: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    revokeAll: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    checkDirectCapture: vi.fn(async () => ({ ok: true as const, value: undefined })),
    requestPermission: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    relaunch: vi.fn(async () => ({ ok: true as const, value: undefined })),
    listInstalledApps: vi.fn(async () => ({ ok: true as const, value: installedApps })),
    pickFolder: vi.fn(async () => ({ ok: true as const, value: '/Users/alice/Projects' })),
    killShellHandle: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    setBrowserConfig: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    browserConnect: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    browserDisconnect: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    openBrowserExtensionDir: vi.fn(async () => ({
      ok: true as const,
      value: { ok: true, extensionDir: '/tmp/browser-extension' },
    })),
  };
  mocks.bridge = {
    onShellEvent: (listener) => {
      mocks.shellListeners.add(listener);
      return () => mocks.shellListeners.delete(listener);
    },
    startSignIn: vi.fn(),
    openSignIn: vi.fn(),
    showMainWindow: vi.fn(),
    setBadge: vi.fn(),
    isWindowFocused: () => true,
    screenShare: false,
    appUrl: { addListener: vi.fn(), getLaunchUrl: vi.fn() },
    desktopAccess: access,
  };
  return access;
};

const publishSnapshot = (snapshot: DesktopAccessSnapshot) => {
  for (const listener of mocks.shellListeners)
    listener({ type: 'desktop-access-status', snapshot });
};

const pushSnapshot = (snapshot: DesktopAccessSnapshot) => act(() => publishSnapshot(snapshot));

const mockPairAndPush = (snapshot: DesktopAccessSnapshot) => {
  mocks.pairAgentOnThisMac.mockImplementationOnce(async () => {
    publishSnapshot(snapshot);
    return snapshot;
  });
};

const makeRoomClient = (
  members: Array<{ userId: string; name?: string; rawDisplayName?: string }>,
  options?: { viewerUserId?: string; roomId?: string }
): MatrixClient => {
  const viewerUserId = options?.viewerUserId ?? '@alice:example.org';
  const targetRoomId = options?.roomId ?? '!room:example.org';
  return {
    getUserId: () => viewerUserId,
    getAccessToken: () => 'matrix-token',
    getOpenIdToken: async () => ({ access_token: 'openid' }),
    getHomeserverUrl: () => 'https://matrix.example.org',
    getRoom: (roomId: string) =>
      roomId === targetRoomId
        ? {
            getJoinedMembers: () =>
              members.map((m) => ({
                userId: m.userId,
                name: m.name ?? m.userId,
                ...(m.rawDisplayName !== undefined ? { rawDisplayName: m.rawDisplayName } : {}),
                membership: 'join',
              })),
          }
        : null,
  } as unknown as MatrixClient;
};

const renderWithStore = (node: React.ReactNode, store = createStore()) =>
  render(
    <ClientConfigProvider value={{}}>
      <Provider store={store}>
        <DestinationTestProvider>
          <ScreenSizeProvider value={ScreenSize.Desktop}>{node}</ScreenSizeProvider>
        </DestinationTestProvider>
      </Provider>
    </ClientConfigProvider>
  );

const provision = vi.fn<typeof fetch>();
let listing: () => Response | Promise<Response>;

beforeEach(() => {
  clearAgentOwnershipCache();
  mocks.useRealTrap = false;
  listing = () => new Response(null, { status: 404 });
  provision
    .mockReset()
    .mockImplementation(async (url) =>
      String(url).endsWith('/owned-agents') ? new Response(null, { status: 404 }) : listing()
    );
  vi.stubGlobal('fetch', provision);
  mocks.bridge = undefined;
  mocks.shellListeners.clear();
  mocks.pairAgentOnThisMac.mockReset();
  mocks.disconnectAgentFromThisMac.mockReset();
  mocks.requestAgentSetupOffer.mockReset();
  mocks.confirmAgentPairing.mockReset();
  // Most tests do not exercise roster reads. Leave them pending; error tests settle explicitly.
  mocks.listAgentPairedComputers.mockReset().mockReturnValue(new Promise(() => {}));
  mocks.agentComputerCapability.mockReset().mockReturnValue('unknown');
  mocks.disconnectAgentComputer.mockReset();
  mocks.exchangeOverOlm.mockReset();
  mocks.forgetRemoteAgentComputer.mockReset().mockResolvedValue(undefined);
  mocks.renameAgentComputerPairing.mockReset().mockResolvedValue(undefined);
  mocks.macDevices = [];
  mocks.relayPairToMac.mockReset();
  mocks.approveIncomingPairInvite.mockReset();
  mocks.declineIncomingPairInvite.mockReset();
  mocks.downloadUrl = MAC_APP_RELEASES_URL;
  mocks.copyToClipboard.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('DesktopAccessModal', () => {
  it('opens directly on the Full Access consent sheet for a single-agent room', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([
      { userId: '@alice:example.org', name: 'Alice' },
      { userId: '@mindroom_router:example.org', name: 'Router' },
      { userId: '@mindroom_code:example.org', name: 'Code' },
      { userId: '@mindroom_foreign:other.org', name: 'Foreign' },
    ]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const allow = await screen.findByRole('button', { name: 'Allow Full Access' });
    const name = /^Mac Computer Access\s*:\s*Code$/;
    const dialog = screen.getByRole('dialog', { name });
    const heading = within(dialog).getByRole('heading', { level: 2, name });
    expect(heading).toBe(within(dialog).getByText('Mac Computer Access'));
    expect(heading.querySelector('bdi')?.textContent).toBe('Code');
    expect(approvalSummary()?.closest('header')).toBe(heading.closest('header'));
    expect(approvalField('agent-id')).toMatchObject({
      dir: 'ltr',
      textContent: '@mindroom_code:example.org',
    });
    expect(approvalField('shared-warning')).toBeNull();
    const id = screen.getByTestId('desktop-access-agent-id');
    expect(id.textContent).toBe('@mindroom_code:example.org');
    expect(id.querySelector('bdi')).toBe(approvalField('agent-id'));
    const actions = within(allow.closest('footer')!).getAllByRole('button');
    expect(actions.map((button) => button.textContent)).toEqual([
      'Allow Full Access',
      'Choose limits...',
      'Cancel',
    ]);
    expect(screen.queryByText(SHARED_DISCLOSURE)).toBeNull();
    expect(
      screen.getByText(
        'Code can see your screen, control every app, and run shell commands as your macOS user, including after restart. MindRoom won’t ask each time. macOS may still ask about screen access. Stop anytime from the menu bar.'
      )
    ).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Allow Full Access' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose limits...' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });

  it('offers only the shared agent in a mixed room and discloses its operator before approval', async () => {
    makeDesktopAccessMock(makeSnapshot({ userId: SHARED_VIEWER }));
    const sharedId = '@mindroom_lark_ab12cd34:mindroom.chat';
    listing = () =>
      Response.json({
        connections: [],
        desktop_pairing_shares: [{ user_id: sharedId, agent_name: 'lark', namespace: 'ab12cd34' }],
      });
    mocks.mx = makeRoomClient(
      [
        { userId: sharedId, name: 'Shared Lark' },
        { userId: '@mindroom_lark_ef56abcd:mindroom.chat', name: 'Other Lark' },
      ],
      { viewerUserId: SHARED_VIEWER }
    );
    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    await screen.findByRole('button', { name: 'Allow Full Access' });
    expect(screen.getByText(SHARED_DISCLOSURE)).toBeTruthy();
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(sharedId);
    expect(approvalField('agent-id')?.textContent).toBe(sharedId);
    expect(approvalField('shared-warning')?.textContent).toBe('External operator');
    expect(screen.queryByText(/Other Lark/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
    expect(await screen.findByRole('button', { name: 'Allow with limits' })).toBeTruthy();
    expect(screen.getByText(SHARED_DISCLOSURE)).toBeTruthy();
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(sharedId);
    expect(approvalField('agent-id')?.textContent).toBe(sharedId);
    expect(approvalField('shared-warning')?.textContent).toBe('External operator');
    expect(mocks.pairAgentOnThisMac).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: 'Full Access until revoked' }));
    expect(screen.queryByRole('button', { name: 'Allow with limits' })).toBeNull();
    mocks.pairAgentOnThisMac.mockResolvedValueOnce(makeSnapshot({ userId: SHARED_VIEWER }));
    fireEvent.click(screen.getByRole('button', { name: 'Allow Full Access' }));
    await waitFor(() =>
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledExactlyOnceWith(
        mocks.mx,
        expect.objectContaining({
          agentUserId: sharedId,
          agentName: 'lark',
          mode: 'full',
          sharedDisclosed: true,
        }),
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      )
    );
  });

  it.each(['provisioning disappeared', 'stored name differs', 'share became exempt'])(
    'blocks shared permission edits when %s',
    async (reason) => {
      const userId = '@mindroom_lark:mindroom.chat';
      const controller = {
        controller_key: 'ctrl:lark',
        pairing_id: 'pair-lark',
        user_id: userId,
        device_id: 'DEV1',
        ed25519: 'KEY1',
        allowed_requester_ids: [SHARED_VIEWER],
        allowed_agent_names: [reason === 'stored name differs' ? 'other' : 'lark'],
      };
      const access = makeDesktopAccessMock(
        makeSnapshot({ controllers: [controller], userId: SHARED_VIEWER })
      );
      listing = () =>
        Response.json({
          connections: [],
          desktop_pairing_shares: [{ user_id: userId, agent_name: 'lark', namespace: '' }],
        });
      mocks.mx = makeRoomClient([{ userId, name: 'Lark' }], { viewerUserId: SHARED_VIEWER });
      const store = createStore();
      store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
      renderWithStore(<DesktopAccessModalRenderer />, store);
      expect(await screen.findByText(SHARED_DISCLOSURE)).toBeTruthy();
      const upgrade = screen.getByRole('button', { name: 'Switch to Full Access' });
      if (reason === 'provisioning disappeared') {
        listing = () => new Response(null, { status: 405 });
      } else if (reason === 'share became exempt') {
        provision.mockImplementation(async (url) =>
          String(url).endsWith('/check-agents')
            ? Response.json({ owned_usernames: ['mindroom_lark'] })
            : Response.json({ connections: [{ namespace: '' }] })
        );
      }

      fireEvent.click(upgrade);
      if (reason === 'provisioning disappeared') {
        expect(await screen.findByText('Could not verify agent ownership.')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Switch to Full Access' })).toBeNull();
      } else {
        expect((await screen.findByRole('alert')).textContent).toMatch(
          reason === 'stored name differs' ? /verified agent name/ : /does not belong/
        );
      }
      expect(access.updateLimits).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy();
    }
  );

  it('shows the multi-agent picker first for multi-agent rooms and advances on click', async () => {
    makeDesktopAccessMock(
      makeSnapshot({
        controllers: [
          {
            controller_key: 'ctrl:1',
            user_id: '@mindroom_code:example.org',
            device_id: 'DEV1',
            ed25519: 'KEY1',
            allowed_requester_ids: ['@alice:example.org'],
            allowed_agent_names: ['code'],
          },
        ],
        consent: { 'ctrl:1': { mode: 'full', grantedAt: 1000, agentName: 'code' } },
        accessibility: 'granted',
        screenRecording: 'granted',
      })
    );
    mocks.mx = makeRoomClient([
      { userId: '@alice:example.org', name: 'Alice' },
      { userId: '@mindroom_code:example.org', name: 'Code' },
      { userId: '@mindroom_code_ab12:example.org', name: 'Code' },
    ]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const codeButton = await screen.findByRole('button', { name: /@mindroom_code:example.org/ });
    const researchButton = screen.getByRole('button', { name: /@mindroom_code_ab12:example.org/ });
    expect(codeButton.textContent).toContain('Full Access active');
    expect(screen.getByRole('dialog', { name: 'Mac Computer Access' })).toBeTruthy();
    const pickerId = within(researchButton).getByText('@mindroom_code_ab12:example.org');
    expect(pickerId.getAttribute('dir')).toBe('ltr');

    fireEvent.click(researchButton);

    expect(await screen.findByRole('button', { name: 'Allow Full Access' })).toBeTruthy();
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(
      '@mindroom_code_ab12:example.org'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
    expect(screen.getByRole('dialog', { name: /^Choose limits\s*:\s*Code$/ })).toBeTruthy();
    const id = screen.getByTestId('desktop-access-agent-id').querySelector('bdi');
    expect(id?.textContent).toBe('@mindroom_code_ab12:example.org');
    expect(id?.dir).toBe('ltr');
  });

  it('shows paused control in the picker and Manage and locks shared switches even in Full Access mode', async () => {
    const agents = [
      { userId: '@mindroom_code:example.org', name: 'Code' },
      { userId: '@mindroom_research:example.org', name: 'Research' },
    ];
    makeDesktopAccessMock(
      makeSnapshot({
        controllers: agents.map(({ userId, name }) => ({
          controller_key: name,
          user_id: userId,
          device_id: name,
          ed25519: 'test-key',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: [name.toLowerCase()],
        })),
        consent: {
          Code: { mode: 'full', grantedAt: 1000 },
          Research: { mode: 'full', grantedAt: 1000 },
        },
        accessibility: 'granted',
        screenRecording: 'granted',
        bridgeState: 'observe_only',
      })
    );
    mocks.mx = makeRoomClient(agents);
    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    expect(await screen.findAllByText('Control paused')).toHaveLength(2);
    expect(screen.queryByText('Full Access active')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /@mindroom_code:example.org/ }));
    expect(await screen.findByText('Control paused')).toBeTruthy();
    const dialog = screen.getByRole('dialog', { name: 'Code on this Mac' });
    const heading = within(dialog).getByRole('heading', { level: 2, name: 'Code on this Mac' });
    expect(heading.querySelector('bdi')?.textContent).toBe('Code');
    expect(within(dialog).getAllByText('@mindroom_code:example.org')).toHaveLength(1);
    expect(within(dialog).getByText('Device: Code')).toBeTruthy();
    expect(within(dialog).queryByText('Agent', { exact: true })).toBeNull();
    expect(approvalSummary()).toBeNull();
    expect(screen.queryByText('Full Access active')).toBeNull();

    const edit = within(dialog).getByRole('button', { name: 'Edit limits...' });
    const actions = within(edit.closest('footer')!).getAllByRole('button');
    expect(actions.slice(-2).map((button) => button.textContent)).toEqual([
      'Edit limits...',
      'Done',
    ]);
    await act(async () => {
      fireEvent.click(edit);
    });
    expect(screen.getByRole('dialog', { name: /^Edit limits\s*:\s*Code$/ })).toBeTruthy();
    expect(approvalField('agent-id')?.textContent).toBe('@mindroom_code:example.org');
    const full = screen.getByRole('radio', { name: 'Full Access until revoked' });
    const shell = screen.getByRole('switch', { name: 'Allow shell commands on this Mac' });
    const screenSwitch = screen.getByRole('switch', { name: 'Full screen (primary-screen)' });
    expect(shell).toHaveProperty('disabled', true);
    expect(screenSwitch).toHaveProperty('disabled', true);
    expect(full.getAttribute('aria-checked')).toBe('true');
    const timed = screen.getByRole('radio', { name: 'Allow control for 1 hour' });
    fireEvent.click(timed);
    expect(timed.getAttribute('aria-checked')).toBe('true');
  });

  it('opens Edit limits for the requested Resume controller and discloses the shared changes before Save', async () => {
    const agentUserId = '@mindroom_code:example.org';
    const access = makeDesktopAccessMock(
      makeSnapshot({
        controllers: ['first', 'second'].map((key) => ({
          controller_key: key,
          user_id: agentUserId,
          device_id: key,
          ed25519: 'test-key',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        })),
        consent: {
          first: { mode: 'full', grantedAt: 1000 },
          second: { mode: 'full', grantedAt: 1000 },
        },
        accessibility: 'granted',
        screenRecording: 'granted',
        bridgeState: 'observe_only',
        allowedAppIds: [],
        shellEnabled: false,
      })
    );
    mocks.mx = makeRoomClient([{ userId: agentUserId, name: 'Code' }]);
    const store = createStore();
    const request = { agentUserId, agentName: 'code' };
    store.set(desktopAccessModalAtom, request);
    renderWithStore(<DesktopAccessModalRenderer />, store);
    await screen.findByRole('button', { name: 'Edit limits...' });
    act(() => store.set(desktopAccessModalAtom, { ...request, resumeControllerKey: 'second' }));

    const fullChoice = await screen.findByRole('radio', { name: 'Full Access until revoked' });
    const dialog = screen.getByRole('dialog', { name: /^Edit limits\s*:/ });
    expect(dialog.classList.contains(css.ModalDialogLimits)).toBe(true);
    const shell = screen.getByRole('switch', { name: 'Allow shell commands on this Mac' });
    const fullScreen = screen.getByRole('switch', { name: 'Full screen (primary-screen)' });
    expect(fullChoice.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: 'Auto-approve for 15 min' })).toHaveProperty(
      'disabled',
      true
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Observe only' }));
    expect(shell.getAttribute('aria-checked')).toBe('false');
    expect(fullScreen.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(fullChoice);
    expect(shell.getAttribute('aria-checked')).toBe('true');
    expect(fullScreen.getAttribute('aria-checked')).toBe('true');
    expect(
      screen.getByText(/Saving Full Access turns on.*for all paired agents for this account/)
    ).toBeTruthy();
    expect(screen.queryByText(/settings stay unchanged/)).toBeNull();
    expect(access.updateLimits).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() =>
      expect(access.updateLimits).toHaveBeenCalledExactlyOnceWith(
        {
          controllerKey: 'second',
          agentName: 'code',
          mode: 'full',
          allowedAppIds: ['primary-screen'],
          fileRoots: [],
          shellEnabled: true,
          shellAutoApproveUntilRevoked: true,
        },
        ACCOUNT_KEY
      )
    );
  });

  it('runs pairAgentOnThisMac on Allow Full Access and shows Shell-ready banner and the outstanding Screen Recording relaunch button', async () => {
    const initial = makeSnapshot({ accessibility: 'missing', screenRecording: 'missing' });
    const paired = makeSnapshot({
      accessibility: 'missing',
      screenRecording: 'missing',
      relaunchRequired: true,
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
      ],
      consent: { 'ctrl:code': { mode: 'full', grantedAt: 1000, agentName: 'code' } },
    });
    const pairedWithAx = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'missing',
      relaunchRequired: true,
      controllers: paired.status!.config.controllers,
      consent: paired.consent,
    });
    const access = makeDesktopAccessMock(initial);
    vi.mocked(access.requestPermission).mockResolvedValueOnce({ ok: true, value: pairedWithAx });
    let finishPairing!: () => void;
    mocks.pairAgentOnThisMac.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finishPairing = resolve;
      });
      publishSnapshot(paired);
      return paired;
    });
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const allowBtn = await screen.findByRole('button', { name: 'Allow Full Access' });
    fireEvent.click(allowBtn);

    await waitFor(() => {
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledWith(
        mocks.mx,
        { agentUserId: '@mindroom_code:example.org', agentName: 'code', mode: 'full' },
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      );
    });

    // The first pairing can publish its controller before the Full Access handshake completes.
    pushSnapshot(makeSnapshot({ controllers: paired.status!.config.controllers }));
    expect(screen.getByRole('button', { name: 'Done' })).toHaveProperty('disabled', true);
    expect(
      screen.queryByRole('heading', { name: 'Reconnect required for Full Access' })
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: /^(Reconnect for|Switch to) Full Access$/ })
    ).toBeNull();
    await act(async () => finishPairing());

    expect(
      await screen.findByText('Shell ready - Waiting for macOS screen & input permissions')
    ).toBeTruthy();

    const axBtn = screen.getByRole('button', { name: 'Allow Accessibility' });
    fireEvent.click(axBtn);
    await waitFor(() => {
      expect(access.requestPermission).toHaveBeenCalledWith('accessibility');
    });
    pushSnapshot(pairedWithAx);
    expect(screen.getByText('Accessibility')).toBeTruthy();
    expect(screen.getAllByText('Allowed')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Allow Accessibility' })).toBeNull();

    const relaunchBtn = screen.getByRole('button', {
      name: 'Relaunch to activate screen control',
    });
    fireEvent.click(relaunchBtn);
    await waitFor(() => {
      expect(access.relaunch).toHaveBeenCalledTimes(1);
    });

    expect(screen.queryByRole('button', { name: /check again/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
  });

  it.each(['local', 'hosted'] as const)(
    'does not manage a %s pairing from another homeserver with the same requester and agent IDs',
    async (kind) => {
      const userId = '@alice:example.org';
      const agentUserId =
        kind === 'local' ? '@mindroom_code:example.org' : '@code.agent:example.org';
      if (kind === 'hosted') {
        provision.mockImplementation(async (url) =>
          String(url).endsWith('/owned-agents')
            ? Response.json({ owned_agents: [{ user_id: agentUserId, agent_name: 'code' }] })
            : listing()
        );
      }
      const controller = {
        controller_key: 'ctrl:code',
        user_id: agentUserId,
        device_id: 'DEV1',
        ed25519: 'test-key',
        allowed_requester_ids: [userId],
        allowed_agent_names: ['code'],
      };
      const activePairing = makeSnapshot({ controllers: [controller] });
      const foreignHomeserver = 'https://other.example.org';
      const foreignKey = desktopAccountKey(foreignHomeserver, userId);
      const foreign = makeSnapshot({ controllers: [controller] });
      foreign.status!.pairing.homeserver = foreignHomeserver;
      const initial: DesktopAccessSnapshot = {
        ...foreign,

        accounts: {
          [foreignKey]: {
            accountKey: foreignKey,
            homeserver: foreignHomeserver,
            userId,
            status: foreign.status!,
            consent: { 'ctrl:code': { mode: 'full', grantedAt: 1 } },
          },
        },
      };
      makeDesktopAccessMock(initial);
      mockPairAndPush({
        ...initial,
        accounts: {
          ...initial.accounts,
          [ACCOUNT_KEY]: {
            accountKey: ACCOUNT_KEY,
            homeserver: 'https://matrix.example.org',
            userId,
            status: activePairing.status!,
            consent: {},
          },
        },
      });
      mocks.mx = makeRoomClient([{ userId: agentUserId, name: 'Code' }]);
      const store = createStore();
      store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
      renderWithStore(<DesktopAccessModalRenderer />, store);

      const allow = await screen.findByRole('button', { name: 'Allow Full Access' });
      expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();
      fireEvent.click(allow);
      expect(await screen.findByRole('button', { name: 'Done' })).toBeTruthy();
      expect(screen.getByText('Restricted')).toBeTruthy();
    }
  );

  it('refreshes Screen Recording permission on window focus: stays retryable if dismissed and flips to Relaunch when granted on disk', async () => {
    const controllers = [
      {
        controller_key: 'ctrl:code',
        user_id: '@mindroom_code:example.org',
        device_id: 'DEV1',
        ed25519: 'KEY1',
        allowed_requester_ids: ['@alice:example.org'],
        allowed_agent_names: ['code'],
      },
    ];
    const consent = { 'ctrl:code': { mode: 'full' as const, grantedAt: 1000, agentName: 'code' } };
    const dismissedSnapshot = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'missing',
      relaunchRequired: false,
      controllers,
      consent,
    });
    const grantedOnDiskSnapshot = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'missing',
      relaunchRequired: true,
      controllers,
      consent,
    });
    let current = dismissedSnapshot;
    const access = makeDesktopAccessMock(dismissedSnapshot);
    vi.mocked(access.status).mockImplementation(async () => ({ ok: true, value: current }));
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    expect(await screen.findByRole('button', { name: 'Allow Screen Recording' })).toBeTruthy();
    expect(access.status).toHaveBeenCalledTimes(1);

    // The button can appear before the effect registers the window focus listener.
    await act(async () => {});

    // Dismissing System Settings without granting keeps Allow Screen Recording retryable.
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(access.status).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Allow Screen Recording' })).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Relaunch to activate screen control' })
    ).toBeNull();

    // Toggling Screen Recording ON on disk + clicking Later flips to Relaunch on focus even with helper status constant.
    current = grantedOnDiskSnapshot;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(access.status).toHaveBeenCalledTimes(3);
    expect(
      screen.getByRole('button', { name: 'Relaunch to activate screen control' })
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow Screen Recording' })).toBeNull();

    // Once both permissions are granted, focus stops polling status.
    current = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'granted',
      relaunchRequired: false,
      controllers,
      consent,
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(access.status).toHaveBeenCalledTimes(4);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(access.status).toHaveBeenCalledTimes(4);
  });

  it('locks shared shell and screen settings when another agent has Full Access, but lets Restricted limits be edited', async () => {
    const initial = makeSnapshot({
      allowedAppIds: ['primary-screen'],
      fileRoots: [],
      shellEnabled: true,
      consent: { 'ctrl:other': { mode: 'full', grantedAt: 1000, agentName: 'other' } },
    });
    const access = makeDesktopAccessMock(initial);
    mockPairAndPush(
      makeSnapshot({
        controllers: [
          {
            controller_key: 'ctrl:code',
            user_id: '@mindroom_code:example.org',
            device_id: 'DEV1',
            ed25519: 'KEY1',
            allowed_requester_ids: ['@alice:example.org'],
            allowed_agent_names: ['code'],
          },
        ],
        accessibility: 'granted',
        screenRecording: 'granted',
      })
    );
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Choose limits...' }));

    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');

    expect(within(perAgentSection).getByRole('heading', { name: 'Per-agent limits' })).toBeTruthy();
    expect(within(perAgentSection).queryByRole('radio', { name: 'Off' })).toBeNull();
    expect(
      within(perAgentSection).queryByRole('switch', { name: 'Allow shell commands on this Mac' })
    ).toBeNull();

    expect(
      within(sharedSection).getByText(
        'Shared apps, folders & shell (applies to all paired agents for this account)'
      )
    ).toBeTruthy();
    expect(
      within(sharedSection).getByText(/shell and full-screen settings stay unchanged/i)
    ).toBeTruthy();
    const shellToggle = within(sharedSection).getByRole('switch', {
      name: 'Allow shell commands on this Mac',
    });
    expect(shellToggle).toHaveProperty('disabled', true);
    expect(
      within(sharedSection).getByRole('switch', { name: 'Full screen (primary-screen)' })
    ).toHaveProperty('disabled', true);

    expect(await within(sharedSection).findByText('Safari')).toBeTruthy();
    fireEvent.click(within(sharedSection).getByLabelText('Safari'));

    fireEvent.click(
      within(perAgentSection).getByRole('radio', { name: 'Allow control for 15 min' })
    );
    fireEvent.click(
      within(perAgentSection).getByRole('radio', { name: 'Auto-approve for 15 min' })
    );

    fireEvent.click(within(sharedSection).getByRole('button', { name: 'Add folder...' }));
    expect(await within(sharedSection).findByText('/Users/alice/Projects')).toBeTruthy();
    expect(access.pickFolder).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Allow with limits' }));

    await waitFor(() => {
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledWith(
        mocks.mx,
        {
          agentUserId: '@mindroom_code:example.org',
          agentName: 'code',
          mode: 'restricted',
          limits: {
            allowedAppIds: ['primary-screen', 'com.apple.Safari'],
            fileRoots: ['/Users/alice/Projects'],
            shellEnabled: true,
            controlDurationSeconds: 900,
            shellAutoApproveSeconds: 900,
          },
        },
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      );
    });
  });

  it('disables per-agent shell approval radios and omits shellAutoApproveSeconds when Mac-wide shell toggle is turned off', async () => {
    const initial = makeSnapshot({ allowedAppIds: ['primary-screen'], shellEnabled: true });
    makeDesktopAccessMock(initial);
    mockPairAndPush(
      makeSnapshot({ accessibility: 'granted', screenRecording: 'granted', shellEnabled: false })
    );
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Choose limits...' }));
    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');

    fireEvent.click(
      within(perAgentSection).getByRole('radio', { name: 'Auto-approve for 15 min' })
    );
    fireEvent.click(
      within(sharedSection).getByRole('switch', { name: 'Allow shell commands on this Mac' })
    );

    const askRadio = within(perAgentSection).getByRole<HTMLButtonElement>('radio', {
      name: 'Ask before each command',
    });
    expect(askRadio.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Allow with limits' }));
    await waitFor(() => {
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledWith(
        mocks.mx,
        {
          agentUserId: '@mindroom_code:example.org',
          agentName: 'code',
          mode: 'restricted',
          limits: {
            allowedAppIds: ['primary-screen'],
            fileRoots: [],
            shellEnabled: false,
          },
        },
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      );
    });
  });

  it('shows waiting-for-permissions banner without Shell ready when shell is disabled, and shows Full Access disclosure before Switch to Full Access', async () => {
    const restricted = makeSnapshot({
      accessibility: 'missing',
      screenRecording: 'missing',
      shellEnabled: false,
      shellReady: false,
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
      ],
      consent: {},
    });
    const full = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'granted',
      controllers: restricted.status!.config.controllers,
      consent: { 'ctrl:code': { mode: 'full', grantedAt: 2000, agentName: 'code' } },
    });
    const access = makeDesktopAccessMock(restricted);
    vi.mocked(access.updateLimits).mockImplementationOnce(async () => {
      publishSnapshot(full);
      return { ok: true, value: full };
    });
    mocks.disconnectAgentFromThisMac.mockResolvedValueOnce('disconnected');
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: '@mindroom_code:example.org',
      agentName: 'code',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    expect(await screen.findByText('Restricted')).toBeTruthy();
    expect(screen.getByText('Waiting for macOS screen & input permissions')).toBeTruthy();
    expect(
      screen.queryByText('Shell ready - Waiting for macOS screen & input permissions')
    ).toBeNull();
    expect(
      await screen.findByText(
        'code can see your screen, control every app, and run shell commands as your macOS user, including after restart. MindRoom won’t ask each time. macOS may still ask about screen access. Stop anytime from the menu bar.'
      )
    ).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'Switch to Full Access' }));
    await waitFor(() => {
      expect(access.updateLimits).toHaveBeenCalledWith(
        {
          controllerKey: 'ctrl:code',
          agentName: 'code',
          mode: 'full',
        },
        ACCOUNT_KEY
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => {
      expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledWith(
        mocks.mx,
        'ctrl:code',
        '@mindroom_code:example.org',
        'code',
        undefined
      );
    });
  });

  it.each(['Manage', 'Edit limits'])(
    'reconnects a legacy pairing for Full Access from %s',
    async (view) => {
      const controller = {
        controller_key: 'ctrl:code',
        user_id: '@mindroom_code:example.org',
        device_id: 'DEV1',
        ed25519: 'KEY1',
        allowed_requester_ids: ['@alice:example.org'],
        allowed_agent_names: ['code'],
      };
      const access = makeDesktopAccessMock(
        makeSnapshot({
          controllers: [{ ...controller, pairing_id: null }],
          fileRoots: ['/Users/alice/Notes'],
        })
      );
      let completePairing!: (snapshot: DesktopAccessSnapshot) => void;
      mocks.pairAgentOnThisMac.mockReturnValueOnce(
        new Promise<DesktopAccessSnapshot>((resolve) => {
          completePairing = (snapshot) => {
            pushSnapshot(snapshot);
            resolve(snapshot);
          };
        })
      );
      mocks.mx = makeRoomClient([]);
      const store = createStore();
      store.set(desktopAccessModalAtom, { agentUserId: controller.user_id, agentName: 'code' });
      renderWithStore(<DesktopAccessModalRenderer />, store);

      if (view === 'Edit limits') {
        fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
        fireEvent.click(await screen.findByRole('checkbox', { name: 'Safari' }));
        fireEvent.click(screen.getByRole('radio', { name: 'Full Access until revoked' }));
        expect(
          screen.getByText(/needs a one-time reconnect before enabling persistent Full Access/)
        ).toBeTruthy();
      } else {
        expect(await screen.findByText('Reconnect required for Full Access')).toBeTruthy();
        expect(screen.getByRole('dialog', { name: 'code on this Mac' })).toBeTruthy();
        expect(approvalSummary()?.closest('[data-y-scrollbar-width]')).toBeNull();
        expect(
          screen.getByText(/Reconnect code once to re-enable persistent Full Access/)
        ).toBeTruthy();
        expect(
          screen.getByText(/code can see your screen, control every app, and run shell commands/)
        ).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Switch to Full Access' })).toBeNull();
      }

      expect(approvalField('agent-id')?.textContent).toBe(controller.user_id);
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect for Full Access' }));
      const progress = screen.getByText('Contacting code...');
      expect(progress.closest('footer')).not.toBeNull();
      expect(access.updateLimits).not.toHaveBeenCalled();
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledExactlyOnceWith(
        mocks.mx,
        {
          agentUserId: controller.user_id,
          agentName: 'code',
          mode: 'full',
          ...(view === 'Edit limits'
            ? {
                limits: {
                  allowedAppIds: ['primary-screen', 'com.apple.Safari'],
                  fileRoots: ['/Users/alice/Notes'],
                  shellEnabled: true,
                  shellAutoApproveUntilRevoked: true,
                },
              }
            : {}),
        },
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      );

      if (view === 'Manage') {
        // The helper can publish the new pairing ID before Full Access is granted.
        pushSnapshot(
          makeSnapshot({
            controllers: [controller],
            accessibility: 'granted',
            screenRecording: 'granted',
          })
        );
        expect(screen.getByText('Restricted access active on this Mac.')).toBeTruthy();
        expect(
          screen.getByRole('heading', { name: 'Reconnect required for Full Access' })
        ).toBeTruthy();
        expect(
          screen.getByText(/Reconnect code once to re-enable persistent Full Access/)
        ).toBeTruthy();
        expect(
          screen.getByRole<HTMLButtonElement>('button', { name: 'Reconnect for Full Access' })
            .disabled
        ).toBe(true);
      }

      completePairing(
        makeSnapshot({
          controllers: [controller],
          accessibility: 'granted',
          screenRecording: 'granted',
          consent: { 'ctrl:code': { mode: 'full', grantedAt: 2000 } },
        })
      );
      expect(await screen.findByText('Full Access active')).toBeTruthy();
      expect(screen.queryByText('Contacting code...')).toBeNull();
    }
  );

  it('relays a shared agent with disclosure and 6-digit SAS, then refreshes its roster', async () => {
    mocks.bridge = undefined;
    mocks.macDevices = [{ device_id: 'MAC1', label: 'Studio Mac', updated_at: 1000 }];
    const userId = '@mindroom_code_ab12cd34:mindroom.chat';
    listing = () =>
      Response.json({
        connections: [],
        desktop_pairing_shares: [{ user_id: userId, agent_name: 'code', namespace: 'ab12cd34' }],
      });
    mocks.mx = makeRoomClient([{ userId, name: 'Code' }], { viewerUserId: SHARED_VIEWER });

    const travel = {
      device_id: 'TRAVEL_HELPER',
      device_user_id: SHARED_VIEWER,
      pairing_ref: 'travel-pairing',
      paired_at_ms: 1,
      updated_at_ms: 1,
      label: 'Travel Mac',
      hostname: null,
      platform: 'darwin',
    } satisfies DesktopPairedComputer;
    const reply = {
      v: 1,
      nonce: 'roster-nonce',
      agent_name: 'code',
      ok: true,
      error: null,
      multi_computer: true,
    } as const;
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce({ ...reply, computers: [travel] })
      .mockResolvedValueOnce({
        ...reply,
        computers: [
          travel,
          { ...travel, device_id: 'HELPER1', pairing_ref: 'studio-pairing', label: 'Studio Mac' },
        ],
      });

    let finishRelay!: () => void;
    mocks.relayPairToMac.mockImplementation(
      async (_mx, _mac, _agentUserId, _agentName, onState) => {
        onState?.({ phase: 'awaiting_mac', sasCode: '482913' });
        await new Promise<void>((resolve) => {
          finishRelay = resolve;
        });
        return { deviceId: 'HELPER1', deviceEd25519: 'ED1', multiComputer: true };
      }
    );

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const sendBtn = await screen.findByRole('button', { name: 'Send to Studio Mac' });
    expect(screen.getByRole('dialog', { name: /^Mac Computer Access\s*:\s*Code$/ })).toBeTruthy();
    expect(screen.getByText(SHARED_DISCLOSURE)).toBeTruthy();
    const roster = within(await screen.findByRole('region', { name: 'Paired computers' }));
    expect(roster.getByText('Travel Mac')).toBeTruthy();
    expect(mocks.listAgentPairedComputers).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      userId,
      'code',
      expect.any(AbortSignal),
      expect.any(Number)
    );
    fireEvent.click(sendBtn);
    expect(mocks.relayPairToMac).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      mocks.macDevices[0],
      userId,
      'code',
      expect.any(Function),
      expect.any(AbortSignal),
      true
    );

    expect(await screen.findByText('482913')).toBeTruthy();
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(userId);
    expect(screen.getByText('Confirm this code on Studio Mac to approve access.')).toBeTruthy();

    await act(async () => {
      finishRelay();
    });

    expect(await screen.findByText('Code is now paired with Studio Mac.')).toBeTruthy();
    expect(await roster.findByText('Studio Mac')).toBeTruthy();
    expect(roster.getByText('Travel Mac')).toBeTruthy();
    expect(screen.getByText(SHARED_DISCLOSURE)).toBeTruthy();
  });

  it('in browser mode with no registered Mac renders Download MindRoom Chat for Mac and Homebrew command', async () => {
    mocks.bridge = undefined;
    mocks.macDevices = [];
    mocks.downloadUrl =
      'https://github.com/mindroom-ai/mindroom-chat/releases/download/v1/MindRoom-Chat.dmg';
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const downloadLink = await screen.findByRole('link', {
      name: 'Download MindRoom Chat for Mac',
    });
    expect(downloadLink.getAttribute('href')).toBe(mocks.downloadUrl);
    expect(downloadLink.getAttribute('target')).toBe('_blank');
    expect(screen.getByText(MAC_APP_BREW_COMMAND)).toBeTruthy();
  });

  it('matches paired controllers strictly on exact Matrix user ID and requester ID without falling back to agent name', () => {
    const snapshot = makeSnapshot({
      controllers: [
        {
          controller_key: 'ctrl:server-a',
          user_id: '@mindroom_assistant:server-a.test',
          device_id: 'DEV_A',
          ed25519: 'KEY_A',
          allowed_requester_ids: ['@alice:server-a.test'],
          allowed_agent_names: ['assistant'],
        },
      ],
    });

    // Different homeserver sharing the same agent name "assistant" must NOT match.
    expect(
      findPairedController(snapshot, '@mindroom_assistant:server-b.test', '@alice:server-a.test')
    ).toBeUndefined();

    // Same agent user ID but different requester must NOT match.
    expect(
      findPairedController(snapshot, '@mindroom_assistant:server-a.test', '@bob:server-a.test')
    ).toBeUndefined();

    // Exact agent user ID + allowed requester ID matches cleanly.
    expect(
      findPairedController(snapshot, '@mindroom_assistant:server-a.test', '@alice:server-a.test')
        ?.controller_key
    ).toBe('ctrl:server-a');
  });

  it('prefers Full Access, then a modern pairing, over an older pairing for the same agent and requester', () => {
    const legacy = {
      controller_key: 'ctrl:legacy',
      pairing_id: null,
      user_id: '@mindroom_code:example.org',
      device_id: 'DEV1',
      ed25519: 'KEY1',
      allowed_requester_ids: ['@alice:example.org'],
      allowed_agent_names: ['code'],
    };
    const modern = {
      ...legacy,
      controller_key: 'ctrl:modern',
      pairing_id: 'pair-2',
      device_id: 'DEV2',
    };
    const full = {
      ...modern,
      controller_key: 'ctrl:full',
      pairing_id: 'pair-3',
      device_id: 'DEV3',
    };
    const match = (snapshot: ScopedDesktopAccess) =>
      findPairedController(snapshot, legacy.user_id, '@alice:example.org')?.controller_key;
    const controllers = [legacy, modern, full];
    expect(match(makeSnapshot({ controllers: [legacy] }))).toBe(legacy.controller_key);
    expect(match(makeSnapshot({ controllers }))).toBe(modern.controller_key);
    expect(
      match(
        makeSnapshot({
          controllers,
          consent: { [full.controller_key]: { mode: 'full', grantedAt: 2000 } },
        })
      )
    ).toBe(full.controller_key);
  });

  it('keeps Full screen off when reopening a shell-only config and drops GUI control to Observe only when turning Full screen off with no apps', async () => {
    const shellOnly = makeSnapshot({
      allowedAppIds: [],
      fileRoots: [],
      shellEnabled: true,
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
      ],
    });
    const access = makeDesktopAccessMock(shellOnly);
    vi.mocked(access.updateLimits).mockResolvedValueOnce({ ok: true, value: shellOnly });
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: '@mindroom_code:example.org',
      agentName: 'code',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');

    const fullScreenSwitch = within(sharedSection).getByRole('switch', {
      name: 'Full screen (primary-screen)',
    });
    expect(fullScreenSwitch.getAttribute('aria-checked')).toBe('false');

    // Full Access previews Full screen. Turning it off drops GUI control to Observe only.
    fireEvent.click(
      within(perAgentSection).getByRole('radio', { name: 'Full Access until revoked' })
    );
    expect(fullScreenSwitch.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(fullScreenSwitch);
    expect(fullScreenSwitch.getAttribute('aria-checked')).toBe('false');
    expect(
      within(perAgentSection)
        .getByRole('radio', { name: 'Observe only' })
        .getAttribute('aria-checked')
    ).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => {
      expect(access.updateLimits).toHaveBeenCalledWith(
        {
          controllerKey: 'ctrl:code',
          agentName: 'code',
          mode: 'restricted',
          allowedAppIds: [],
          fileRoots: [],
          shellEnabled: true,
        },
        ACCOUNT_KEY
      );
    });
  });

  it('keeps shell-only initial GUI choice as Observe only even when controller has Full Access consent and preserves allowedAppIds=[] on immediate save', async () => {
    const shellOnlyWithFullConsent = makeSnapshot({
      allowedAppIds: [],
      fileRoots: [],
      shellEnabled: true,
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
      ],
      consent: { 'ctrl:code': { mode: 'full', grantedAt: 1000, agentName: 'code' } },
    });
    const access = makeDesktopAccessMock(shellOnlyWithFullConsent);
    vi.mocked(access.updateLimits).mockResolvedValueOnce({
      ok: true,
      value: shellOnlyWithFullConsent,
    });
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: '@mindroom_code:example.org',
      agentName: 'code',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');

    expect(
      within(perAgentSection)
        .getByRole('radio', { name: 'Observe only' })
        .getAttribute('aria-checked')
    ).toBe('true');
    expect(
      within(sharedSection)
        .getByRole('switch', { name: 'Full screen (primary-screen)' })
        .getAttribute('aria-checked')
    ).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => {
      expect(access.updateLimits).toHaveBeenCalledWith(
        {
          controllerKey: 'ctrl:code',
          agentName: 'code',
          mode: 'restricted',
          allowedAppIds: [],
          fileRoots: [],
          shellEnabled: true,
          shellAutoApproveUntilRevoked: true,
        },
        ACCOUNT_KEY
      );
    });
  });

  it('passes stored controller allowed_agent_names[0] when disconnecting a namespaced agent', async () => {
    const paired = makeSnapshot({
      controllers: [
        {
          controller_key: 'ctrl:writer',
          user_id: '@mindroom_writer_ab12:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['writer'],
        },
      ],
    });
    makeDesktopAccessMock(paired);
    mocks.disconnectAgentFromThisMac.mockResolvedValueOnce('disconnected');
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: '@mindroom_writer_ab12:example.org',
      agentName: 'writer_ab12',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    await waitFor(() => {
      expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledWith(
        mocks.mx,
        'ctrl:writer',
        '@mindroom_writer_ab12:example.org',
        'writer',
        undefined
      );
    });
  });

  it('excludes a namespaced router with a sibling agent and opens directly on the clean rawDisplayName', async () => {
    const initial = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'granted',
      userId: '@alice:matrix.localhost',
    });
    const paired = makeSnapshot({
      userId: '@alice:matrix.localhost',
      accessibility: 'granted',
      screenRecording: 'granted',
      controllers: [
        {
          controller_key: 'ctrl:helper',
          user_id: '@mindroom_helper_t528831bc:matrix.localhost',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:matrix.localhost'],
          allowed_agent_names: ['helper_t528831bc'],
        },
      ],
      consent: {
        'ctrl:helper': { mode: 'full', grantedAt: 1000, agentName: 'helper_t528831bc' },
      },
    });
    makeDesktopAccessMock(initial);
    mockPairAndPush(paired);
    mocks.mx = makeRoomClient(
      [
        { userId: '@alice:matrix.localhost', name: 'Alice', rawDisplayName: 'Alice' },
        {
          userId: '@mindroom_helper_t528831bc:matrix.localhost',
          name: 'Helper (@mindroom_helper_t528831bc:matrix.localhost)',
          rawDisplayName: 'Helper',
        },
        {
          userId: '@mindroom_router_t528831bc:matrix.localhost',
          name: 'Router',
          rawDisplayName: 'Router',
        },
      ],
      { viewerUserId: '@alice:matrix.localhost', roomId: '!room:matrix.localhost' }
    );

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:matrix.localhost' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    expect(await screen.findByRole('button', { name: 'Allow Full Access' })).toBeTruthy();
    expect(screen.queryByText(/router/i)).toBeNull();
    expect(
      screen.getByText(
        'Helper can see your screen, control every app, and run shell commands as your macOS user, including after restart. MindRoom won’t ask each time. macOS may still ask about screen access. Stop anytime from the menu bar.'
      )
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Allow Full Access' }));

    await waitFor(() => {
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledWith(
        mocks.mx,
        {
          agentUserId: '@mindroom_helper_t528831bc:matrix.localhost',
          agentName: 'helper_t528831bc',
          mode: 'full',
        },
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      );
    });

    expect(await screen.findByRole('button', { name: 'Done' })).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Helper on this Mac' })).toBeTruthy();
    expect(screen.getAllByText('Full Access active')).toHaveLength(1);
    expect(screen.getByText(/This helper can’t run the check/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
  });

  it('resolves clean displayName from room members when opened with preselected agentUserId and roomId', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient(
      [
        {
          userId: '@mindroom_helper_t528831bc:matrix.localhost',
          name: 'Helper (@mindroom_helper_t528831bc:matrix.localhost)',
          rawDisplayName: 'Helper',
        },
        {
          userId: '@mindroom_router_t528831bc:matrix.localhost',
          name: 'Router',
          rawDisplayName: 'Router',
        },
      ],
      { viewerUserId: '@alice:matrix.localhost', roomId: '!room:matrix.localhost' }
    );

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      roomId: '!room:matrix.localhost',
      agentUserId: '@mindroom_helper_t528831bc:matrix.localhost',
      agentName: 'helper_t528831bc',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const dialog = await screen.findByRole('dialog', {
      name: /^Mac Computer Access\s*:\s*Helper$/,
    });
    expect(await within(dialog).findByRole('button', { name: 'Allow Full Access' })).toBeTruthy();
    expect(within(dialog).getByText('Helper', { selector: 'dd bdi' })).toBeTruthy();
    expect(within(dialog).getByTestId('desktop-access-agent-id').textContent).toBe(
      '@mindroom_helper_t528831bc:matrix.localhost'
    );
  });

  it('keeps a standalone mindroom_router_<ns> agent and falls back to agentName when display names equal userId', () => {
    const resolved = resolveRoomAgents(
      [
        {
          userId: '@mindroom_router_foo1:example.org',
          name: '@mindroom_router_foo1:example.org',
          rawDisplayName: '@mindroom_router_foo1:example.org',
          membership: 'join',
        },
        {
          userId: '@mindroom_code:example.org',
          name: 'Code',
          rawDisplayName: '   ',
          membership: 'join',
        },
      ],
      '@alice:example.org'
    );

    expect(resolved).toEqual([
      { userId: '@mindroom_code:example.org', agentName: 'code', displayName: 'Code' },
      {
        userId: '@mindroom_router_foo1:example.org',
        agentName: 'router_foo1',
        displayName: 'router_foo1',
      },
    ]);
  });

  it('hides app checkboxes in Full Access and restores the selection for timed control', async () => {
    makeDesktopAccessMock(makeSnapshot());
    renderWithStore(
      <ChooseLimitsForm agentName="Helper" snapshot={null} onSave={vi.fn()} onCancel={vi.fn()} />
    );

    const apps = within(screen.getByTestId('limits-shared-section'));
    fireEvent.click(await apps.findByRole('checkbox', { name: 'Safari' }));
    const observe = screen.getByRole('radio', { name: 'Observe only' });
    const full = screen.getByRole('radio', { name: 'Full Access until revoked' });
    expect(observe.tabIndex).toBe(0);
    observe.focus();
    fireEvent.keyDown(observe, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(full);
    expect(full.getAttribute('aria-checked')).toBe('true');
    expect(observe.tabIndex).toBe(-1);

    const note =
      'Full Access includes every app on this Mac, except MindRoom and protected macOS apps such as Passwords and Keychain Access.';
    expect(apps.getByText('Allowed Mac apps')).toBeTruthy();
    expect(apps.getByText(note)).toBeTruthy();
    expect(apps.queryAllByRole('checkbox')).toHaveLength(0);

    fireEvent.click(screen.getByRole('radio', { name: 'Allow control for 1 hour' }));
    expect(apps.queryByText(note)).toBeNull();
    expect(apps.getByRole('checkbox', { name: 'Safari' })).toHaveProperty('checked', true);
  });

  it.each([false, true])(
    'saves the same timed grant after navigating through Full Access (shell enabled: %s)',
    (shellEnabled) => {
      const allowedAppIds = ['com.apple.Safari'];
      const snapshot = makeSnapshot({ allowedAppIds, shellEnabled });
      const onSave = vi.fn();
      const renderForm = () =>
        renderWithStore(
          <ChooseLimitsForm
            agentName="Helper"
            snapshot={snapshot}
            onSave={onSave}
            onCancel={vi.fn()}
          />
        );
      const timed = () => screen.getByRole('radio', { name: 'Allow control for 1 hour' });
      const save = () => fireEvent.click(screen.getByRole('button', { name: 'Allow with limits' }));

      const direct = renderForm();
      fireEvent.click(timed());
      save();
      direct.unmount();

      renderForm();
      const observe = screen.getByRole('radio', { name: 'Observe only' });
      const full = screen.getByRole('radio', { name: 'Full Access until revoked' });
      observe.focus();
      fireEvent.keyDown(observe, { key: 'ArrowUp' });
      expect(full.getAttribute('aria-checked')).toBe('true');
      fireEvent.click(screen.getByRole('radio', { name: 'Auto-approve until revoked' }));
      fireEvent.keyDown(full, { key: 'ArrowUp' });
      expect(timed().getAttribute('aria-checked')).toBe('true');
      save();

      const grant = {
        mode: 'restricted',
        limits: { allowedAppIds, fileRoots: [], shellEnabled, controlDurationSeconds: 3600 },
      };
      expect(onSave.mock.calls).toEqual([[grant], [grant]]);
    }
  );

  it.each([false, true])(
    'saves the selected shell and GUI grants after leaving Full Access (has app: %s)',
    async (hasApp) => {
      const controller = {
        controller_key: 'ctrl:code',
        user_id: '@mindroom_code:example.org',
        device_id: 'DEV1',
        ed25519: 'KEY1',
        allowed_requester_ids: ['@alice:example.org'],
        allowed_agent_names: ['code'],
      };
      const allowedAppIds = hasApp ? ['com.apple.Safari'] : [];
      const access = makeDesktopAccessMock(
        makeSnapshot({ allowedAppIds, shellEnabled: !hasApp, controllers: [controller] })
      );
      mocks.mx = makeRoomClient([]);
      const store = createStore();
      store.set(desktopAccessModalAtom, { agentUserId: controller.user_id, agentName: 'code' });
      renderWithStore(<DesktopAccessModalRenderer />, store);

      fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
      fireEvent.click(screen.getByRole('radio', { name: 'Full Access until revoked' }));
      const timedGui = () => screen.queryByRole('radio', { name: 'Allow control for 1 hour' });
      if (!hasApp) expect(timedGui()).toBeNull();
      const timedShell = screen.getByRole('radio', { name: 'Auto-approve for 15 min' });
      fireEvent.click(timedShell);
      expect(timedShell.getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('radio', { name: 'Observe only', checked: true })).toBeTruthy();
      if (hasApp) fireEvent.click(screen.getByRole('radio', { name: 'Allow control for 1 hour' }));
      else expect(timedGui()).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
      await waitFor(() =>
        expect(access.updateLimits).toHaveBeenCalledExactlyOnceWith(
          {
            controllerKey: controller.controller_key,
            agentName: 'code',
            mode: 'restricted',
            allowedAppIds,
            fileRoots: [],
            shellEnabled: true,
            shellAutoApproveSeconds: 900,
            ...(hasApp ? { controlDurationSeconds: 3600 } : {}),
          },
          ACCOUNT_KEY
        )
      );
    }
  );

  it('lets app labels toggle their checkbox and keeps save errors beside the footer actions', async () => {
    const paired = makeSnapshot({
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
      ],
    });
    const access = makeDesktopAccessMock(paired);
    vi.mocked(access.updateLimits).mockResolvedValueOnce({
      ok: false,
      code: 'helper_error',
      message: 'Helper rejected limits',
    });
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: '@mindroom_code:example.org',
      agentName: 'code',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');
    const safariCheckbox = await within(sharedSection).findByRole<HTMLInputElement>('checkbox', {
      name: 'Safari',
    });

    const dialog = screen.getByRole('dialog');
    expect(dialog.classList.contains(css.ModalDialogLimits)).toBe(true);

    const footer = dialog.querySelector('footer')!;
    expect(footer.contains(perAgentSection)).toBe(false);
    expect(footer.contains(sharedSection)).toBe(false);
    expect(within(footer).getByRole('button', { name: 'Cancel' })).toBeTruthy();

    expect(safariCheckbox.checked).toBe(false);
    fireEvent.click(within(sharedSection).getByText('Safari'));
    expect(safariCheckbox.checked).toBe(true);
    fireEvent.click(within(sharedSection).getByText('com.apple.Safari'));
    expect(safariCheckbox.checked).toBe(false);

    fireEvent.click(within(footer).getByRole('button', { name: 'Save limits' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Helper rejected limits');
    expect(footer.contains(alert)).toBe(true);
  });

  it('shows the account browser setting in Edit limits and opens its settings without saving', async () => {
    const controller: DesktopAccessControllerConfig = {
      controller_key: 'ctrl:code',
      user_id: '@mindroom_code:example.org',
      device_id: 'DEV1',
      ed25519: 'KEY1',
      allowed_requester_ids: ['@alice:example.org'],
      allowed_agent_names: ['code'],
    };
    const access = makeDesktopAccessMock(
      makeSnapshot({ controllers: [controller], browserConfigured: false })
    );
    mocks.mx = makeRoomClient([]);
    const store = createStore();
    store.set(desktopAccessModalAtom, { agentUserId: controller.user_id, agentName: 'code' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
    expect(screen.getByText('Browser Control')).toBeTruthy();
    expect(screen.getByText('Off for this account')).toBeTruthy();

    pushSnapshot(makeSnapshot({ controllers: [controller], browserConfigured: true }));
    expect(await screen.findByText('On for this account')).toBeTruthy();

    const openSettings = screen.getByRole('button', {
      name: 'Open Settings',
      description: 'Opening Settings closes this dialog without saving limits.',
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Allow control for 15 min' }));
    fireEvent.click(openSettings);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(store.get(settingsModalAtom)).toMatchObject({
      initialPage: 'thisMac',
      initialSetting: 'thisMacBrowserControl',
    });
    expect(mocks.pairAgentOnThisMac).not.toHaveBeenCalled();
    expect(access.updateLimits).not.toHaveBeenCalled();
    expect(access.setBrowserConfig).not.toHaveBeenCalled();
  });
});

describe('DesktopAccessModal ownership', () => {
  const agentUserId = '@mindroom_code_ab12cd34:mindroom.chat';
  const viewerUserId = '@alice:mindroom.chat';
  const room = { roomId: '!room:example.org' };
  const open = (members = [{ userId: agentUserId, name: 'Code' }]) => {
    mocks.mx = makeRoomClient(members, { viewerUserId });
    const store = createStore();
    store.set(desktopAccessModalAtom, room);
    renderWithStore(<DesktopAccessModalRenderer />, store);
    return store;
  };

  it.each(['Close', 'Disconnect'])(
    'keeps %s focused when ownership verification adds the upgrade summary',
    async (name) => {
      mocks.useRealTrap = true;
      makeDesktopAccessMock(
        makeSnapshot({
          userId: viewerUserId,
          controllers: [
            {
              controller_key: 'ctrl:code',
              user_id: agentUserId,
              device_id: 'DEV1',
              ed25519: 'KEY1',
              allowed_requester_ids: [viewerUserId],
              allowed_agent_names: ['code'],
            },
          ],
        })
      );
      let finishVerification!: (response: Response) => void;
      const verification = new Promise<Response>((resolve) => {
        finishVerification = resolve;
      });
      listing = () => verification;
      open();

      await screen.findByRole('button', { name: 'Done' });
      const dialog = screen.getByRole('dialog', { name: 'Code on this Mac' });
      const action = () => within(dialog).getByRole('button', { name });
      expect(approvalSummary()).toBeNull();
      action().focus();
      expect(document.activeElement).toBe(action());

      await act(async () =>
        finishVerification(Response.json({ connections: [{ namespace: 'ab12cd34' }] }))
      );
      expect(screen.getByRole('button', { name: 'Switch to Full Access' })).toBeTruthy();
      expect(approvalField('agent-id')?.textContent).toBe(agentUserId);
      expect(document.activeElement).toBe(action());
    }
  );

  const hostedMembers = [
    { userId: '@studio.agent:example.org', name: 'Studio', membership: 'join' },
    { userId: '@search.agent:example.org', name: 'Search', membership: 'join' },
  ] as const;
  const [studio, search] = hostedMembers;
  const ownedHosted = (...members: (typeof hostedMembers)[number][]) =>
    Response.json({
      owned_agents: members.map(({ userId, name }) => ({
        user_id: userId,
        agent_name: name.toLowerCase(),
      })),
    });
  const openHosted = (respond: () => Response | Promise<Response>) => {
    provision.mockImplementation(async (url) =>
      String(url).endsWith('/owned-agents') ? respond() : new Response(null, { status: 404 })
    );
    const mx = makeRoomClient([...hostedMembers], { viewerUserId: '@viewer:example.org' });
    renderWithStore(
      <DesktopAccessModal mx={mx} members={hostedMembers} runUia={vi.fn()} onClose={vi.fn()} />
    );
  };

  const refreshCases = [
    ['limits editor', 'unchanged'],
    ['browser pairing', 'second owned agent'],
    ['browser pairing', 'HTTP 503'],
  ] as const;

  it.each(refreshCases)(
    'keeps the %s mounted through an ownership refresh (%s)',
    async (flow, refreshResult) => {
      vi.useFakeTimers();
      let hostedListing = () => Promise.resolve(ownedHosted(studio));
      let relaySignal: AbortSignal | undefined;
      let finishRelay!: () => void;
      if (flow === 'limits editor') {
        makeDesktopAccessMock(makeSnapshot());
      } else {
        mocks.macDevices = [{ device_id: 'MAC1', label: 'Test Mac', updated_at: 1000 }];
        mocks.relayPairToMac.mockImplementation(async (_mx, _mac, _id, _name, onState, signal) => {
          relaySignal = signal;
          onState?.({ phase: 'awaiting_mac', sasCode: '123456' });
          await new Promise<void>((resolve) => {
            finishRelay = resolve;
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { deviceId: 'HELPER1', deviceEd25519: 'ED1', multiComputer: false };
        });
      }
      openHosted(() => hostedListing());
      await act(() => vi.advanceTimersByTimeAsync(0));

      let assertActive: () => void;
      if (flow === 'limits editor') {
        fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
        const draft = screen.getByRole('radio', { name: 'Allow control for 15 min' });
        fireEvent.click(draft);
        assertActive = () => {
          expect(draft.isConnected).toBe(true);
          expect(draft.getAttribute('aria-checked')).toBe('true');
        };
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Send to Test Mac' }));
        const code = screen.getByText('123456');
        assertActive = () => {
          expect(code.isConnected).toBe(true);
          expect(relaySignal?.aborted).toBe(false);
        };
      }

      let finishRefresh!: (response: Response) => void;
      const refresh = new Promise<Response>((resolve) => {
        finishRefresh = resolve;
      });
      hostedListing = () => refresh;
      await act(() => vi.advanceTimersByTimeAsync(300_000));
      expect(provision).toHaveBeenCalledTimes(4);
      assertActive();
      await act(async () => {
        finishRefresh(
          refreshResult === 'HTTP 503'
            ? new Response(null, { status: 503 })
            : refreshResult === 'second owned agent'
              ? ownedHosted(studio, search)
              : ownedHosted(studio)
        );
      });
      assertActive();
      if (flow === 'browser pairing') {
        expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(studio.userId);
        await act(async () => finishRelay());
        expect(screen.getByText('Studio is now paired with Test Mac.')).toBeTruthy();
      }
    }
  );

  it('keeps a hosted limits draft but blocks saving until ownership recovers from a 503', async () => {
    vi.useFakeTimers();
    makeDesktopAccessMock(makeSnapshot());
    mocks.pairAgentOnThisMac.mockResolvedValue(makeSnapshot());
    let hostedListing = () => ownedHosted(studio);
    openHosted(() => hostedListing());
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
    const draft = screen.getByRole('radio', { name: 'Allow control for 15 min' });
    const save = screen.getByRole('button', { name: 'Allow with limits' });
    fireEvent.click(draft);

    hostedListing = () => new Response(null, { status: 503 });
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(screen.getByRole('alert').textContent).toBe('Could not verify agent ownership.');
    expect(draft.isConnected).toBe(true);
    expect(draft.getAttribute('aria-checked')).toBe('true');
    expect(save).toHaveProperty('disabled', true);
    fireEvent.click(save);
    expect(mocks.pairAgentOnThisMac).not.toHaveBeenCalled();

    hostedListing = () => ownedHosted(studio);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(save).toHaveProperty('disabled', true);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(draft.isConnected).toBe(true);
    expect(draft.getAttribute('aria-checked')).toBe('true');
    expect(save).toHaveProperty('disabled', false);

    await act(async () => fireEvent.click(save));
    expect(mocks.pairAgentOnThisMac).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        agentUserId: studio.userId,
        mode: 'restricted',
        limits: expect.objectContaining({ controlDurationSeconds: 900 }),
      }),
      expect.any(Function),
      expect.any(Function),
      expect.any(AbortSignal)
    );
  });

  it('discards an ineligible agent’s limits draft instead of applying it to the remaining agent', async () => {
    vi.useFakeTimers();
    makeDesktopAccessMock(makeSnapshot());
    let hostedListing = () => ownedHosted(studio, search);
    openHosted(() => hostedListing());
    await act(() => vi.advanceTimersByTimeAsync(0));

    fireEvent.click(screen.getByRole('button', { name: /Studio/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
    const control = () => screen.getByRole('radio', { name: 'Allow control for 15 min' });
    fireEvent.click(control());
    expect(control().getAttribute('aria-checked')).toBe('true');

    hostedListing = () => ownedHosted(search);
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(screen.queryByRole('button', { name: 'Allow with limits' })).toBeNull();
    expect(mocks.pairAgentOnThisMac).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Search/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(search.userId);
    expect(control().getAttribute('aria-checked')).toBe('false');
  });

  it('opens consent directly for the only owned agent in a mixed room', async () => {
    makeDesktopAccessMock(makeSnapshot());
    listing = () => Response.json({ connections: [{ namespace: 'ab12cd34' }] });
    const other = '@mindroom_code_ef12cd34:mindroom.chat';
    open([
      { userId: other, name: 'Code' },
      { userId: agentUserId, name: 'Code' },
    ]);
    expect(await screen.findByRole('button', { name: 'Allow Full Access' })).toBeTruthy();
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(agentUserId);
    expect(screen.queryByText(other)).toBeNull();
    expect(
      screen.queryByText('Choose which agent in this room should connect to this Mac.')
    ).toBeNull();
  });

  it('shows a verified custom-localpart agent in the picker and pairs with its authoritative name', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.pairAgentOnThisMac.mockResolvedValue(makeSnapshot());
    const custom = '@z.alice.studio:example.org';
    mocks.mx = makeRoomClient([
      { userId: custom, name: 'Studio' },
      { userId: '@mindroom_code_ab12cd34:example.org', name: 'Code' },
      { userId: '@unowned:example.org', name: 'Unowned' },
    ]);
    listing = () => Response.json({ connections: [{ namespace: 'ab12cd34' }] });
    provision.mockImplementation(async (url) =>
      String(url).endsWith('/owned-agents')
        ? Response.json({ owned_agents: [{ user_id: custom, agent_name: 'studio' }] })
        : listing()
    );
    const store = createStore();
    store.set(desktopAccessModalAtom, room);
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: /Studio/ }));
    expect(screen.queryByText('Unowned')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Allow Full Access' }));
    await waitFor(() =>
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledWith(
        mocks.mx,
        expect.objectContaining({ agentUserId: custom, agentName: 'studio' }),
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      )
    );
  });

  it('offers Retry when the hosted probe is temporarily unavailable in a custom-localpart room', async () => {
    const custom = '@z.alice.studio:example.org';
    mocks.mx = makeRoomClient([{ userId: custom, name: 'Studio' }]);
    let hostedResponse = () => new Response(null, { status: 503 });
    provision.mockImplementation(async (url) =>
      String(url).endsWith('/owned-agents') ? hostedResponse() : listing()
    );
    const store = createStore();
    store.set(desktopAccessModalAtom, room);
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const retry = await screen.findByRole('button', { name: 'Try again' });
    hostedResponse = () =>
      Response.json({ owned_agents: [{ user_id: custom, agent_name: 'studio' }] });
    fireEvent.click(retry);
    expect(
      await screen.findByRole('link', { name: 'Download MindRoom Chat for Mac' })
    ).toBeTruthy();
  });

  it('reopens from the five-minute cache without loading, but refreshes on Allow', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const access = makeDesktopAccessMock(makeSnapshot());
    const { pairAgentOnThisMac } = await vi.importActual<
      typeof import('./desktopAccessController')
    >('./desktopAccessController');
    mocks.pairAgentOnThisMac.mockImplementationOnce(pairAgentOnThisMac);
    listing = () => Response.json({ connections: [{ namespace: 'ab12cd34' }] });
    const store = open();
    await screen.findByRole('button', { name: 'Allow Full Access' });
    expect(provision).toHaveBeenCalledTimes(1);
    act(() => store.set(desktopAccessModalAtom, null));

    now.mockReturnValue(start + 60_000);
    listing = () => Response.json({ connections: [] });
    act(() => store.set(desktopAccessModalAtom, room));
    const allow = screen.getByRole('button', { name: 'Allow Full Access' });
    expect(screen.queryByText('Verifying agent ownership...')).toBeNull();
    expect(provision).toHaveBeenCalledTimes(1);

    fireEvent.click(allow);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(provision).toHaveBeenCalledTimes(2);
    expect(provision.mock.calls.map(([url]) => String(url))).toEqual(
      Array<string>(2).fill('https://matrix.example.org/v1/local-mindroom/connections')
    );
    expect(access.beginSetup).not.toHaveBeenCalled();
  });

  it('blocks an unowned agent, fails closed during outages, and can retry', async () => {
    makeDesktopAccessMock(makeSnapshot());
    listing = () => new Response(null, { status: 503 });
    open();
    expect(screen.getByText('Verifying agent ownership...')).toBeTruthy();
    expect(await screen.findByText('Could not verify agent ownership.')).toBeTruthy();
    listing = () => Response.json({ connections: [{ namespace: 'other' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByText(
        'This agent does not belong to your account or a linked Local MindRoom installation.'
      )
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow Full Access' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Choose limits...' })).toBeNull();
  });

  it('offers a retry above the paired-only list when verification fails', async () => {
    makeDesktopAccessMock(
      makeSnapshot({
        userId: viewerUserId,
        controllers: [
          {
            controller_key: 'ctrl:code',
            user_id: agentUserId,
            device_id: 'DEV1',
            ed25519: 'KEY1',
            allowed_requester_ids: [viewerUserId],
            allowed_agent_names: ['code'],
          },
        ],
      })
    );
    listing = () => new Response(null, { status: 503 });
    const other = '@mindroom_code_ef12cd34:mindroom.chat';
    mocks.mx = makeRoomClient(
      [
        { userId: agentUserId, name: 'Code' },
        { userId: other, name: 'Code' },
      ],
      { viewerUserId }
    );
    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not verify agent ownership.'
    );
    const paired = screen.getByRole('button', { name: new RegExp(agentUserId) });
    const retry = screen.getByRole('button', { name: 'Try again' });
    expect(retry.compareDocumentPosition(paired) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(other)).toBeNull();
    listing = () =>
      Response.json({ connections: [{ namespace: 'ab12cd34' }, { namespace: 'ef12cd34' }] });
    fireEvent.click(retry);
    expect(await screen.findByText(other)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['revoked', 'share removed', 'outage', 'unavailable helper'])(
    'preserves Disconnect but blocks changes after %s',
    async (problem) => {
      const shared = problem === 'share removed';
      const userId = shared ? '@mindroom_code:mindroom.chat' : agentUserId;
      const controller = {
        controller_key: 'ctrl:code',
        pairing_id: problem === 'outage' ? null : 'pair-code',
        user_id: userId,
        device_id: 'DEV1',
        ed25519: 'KEY1',
        allowed_requester_ids: [viewerUserId],
        allowed_agent_names: ['code'],
      };
      const snapshot = makeSnapshot({ controllers: [controller], userId: viewerUserId });
      const access = makeDesktopAccessMock(snapshot);
      mocks.disconnectAgentFromThisMac.mockResolvedValueOnce('disconnected');
      listing = () =>
        Response.json(
          shared
            ? {
                connections: [],
                desktop_pairing_shares: [{ user_id: userId, agent_name: 'code', namespace: '' }],
              }
            : { connections: [{ namespace: 'ab12cd34', client_name: 'Studio Mac' }] }
        );
      open([{ userId, name: 'Code' }]);
      expect(
        await screen.findByText(shared ? SHARED_DISCLOSURE : 'Local MindRoom: Studio Mac')
      ).toBeTruthy();
      expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(userId);
      const fullAccessAction =
        problem === 'outage' ? 'Reconnect for Full Access' : 'Switch to Full Access';
      expect(screen.getByRole('button', { name: fullAccessAction })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Edit limits...' }));
      expect(screen.getByRole('button', { name: 'Save limits' })).toBeTruthy();
      let warning: string;
      if (problem === 'unavailable helper') {
        warning = 'The helper is unavailable.';
        pushSnapshot({ ...snapshot, availability: 'helper_missing', helperError: warning });
      } else {
        warning =
          problem === 'outage'
            ? 'Could not verify agent ownership.'
            : 'This agent does not belong to your account or a linked Local MindRoom installation.';
        listing = () =>
          problem === 'outage'
            ? new Response(null, { status: 503 })
            : Response.json({
                connections: shared ? [] : [{ namespace: 'ab12cd34', revoked_at: '2026-11-01' }],
              });
        act(() => notifyLocalMindroomConnectionsChanged(viewerUserId));
      }
      expect(await screen.findByText(warning)).toBeTruthy();
      if (problem === 'outage') {
        const retry = screen.getByRole('button', { name: 'Try again' });
        const requestsBeforeRetry = provision.mock.calls.length;
        fireEvent.click(retry);
        await waitFor(() =>
          expect(provision.mock.calls.length).toBeGreaterThan(requestsBeforeRetry)
        );
        expect(await screen.findByText(warning)).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Save limits' })).toHaveProperty(
          'disabled',
          true
        );
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      }
      expect(screen.queryByRole('button', { name: 'Save limits' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Edit limits...' })).toBeNull();
      expect(screen.queryByRole('button', { name: fullAccessAction })).toBeNull();
      expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
      await waitFor(() =>
        expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledWith(
          mocks.mx,
          controller.controller_key,
          userId,
          'code',
          undefined
        )
      );
      expect(access.updateLimits).not.toHaveBeenCalled();
    }
  );
});

const sampleIncoming: IncomingPairInvite = {
  invite: {
    v: 1,
    nonce: 'n-1',
    agent_name: 'code',
    agent_user_id: '@mindroom_code:example.org',
    controller: {
      user_id: '@mindroom_code:example.org',
      device_id: 'AGENTDEV',
      ed25519: 'AGENTKEY',
    },
    homeserver: 'https://matrix.example.org',
    user_id: '@alice:example.org',
    code: 'SECRET-CODE',
    cloudflare_access: false,
    requester_label: 'Chrome on Mac',
    sas_code: '654321',
  },
  senderDeviceId: 'BROWSER1',
  senderEd25519: 'BROWSERKEY',
  receivedAt: 1000,
  installName: 'Studio Mac',
};

describe('IncomingPairInviteModal', () => {
  const expectIdentity = () => {
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(
      sampleIncoming.invite.agent_user_id
    );
    expect(screen.getByText('Device: AGENTDEV')).toBeTruthy();
    expect(screen.getByText('Device: BROWSER1')).toBeTruthy();
    expect(screen.getByText('Chrome on Mac', { selector: 'dd bdi' })).toBeTruthy();
    expect(screen.getByText('Local MindRoom: Studio Mac')).toBeTruthy();
  };

  it('discloses the verified shared agent and its operator before Mac approval', async () => {
    makeDesktopAccessMock(makeSnapshot({ userId: SHARED_VIEWER }));
    mocks.mx = makeRoomClient([], { viewerUserId: SHARED_VIEWER });
    const store = createStore();
    const incoming = {
      ...sampleIncoming,
      installName: undefined,
      shared: true,
      invite: {
        ...sampleIncoming.invite,
        v: 3 as const,
        user_id: SHARED_VIEWER,
        agent_user_id: '@mindroom_code_ab12cd34:mindroom.chat',
        controller: {
          ...sampleIncoming.invite.controller,
          user_id: '@mindroom_code_ab12cd34:mindroom.chat',
        },
      },
    };
    store.set(incomingPairInviteAtom, incoming);
    renderWithStore(<IncomingPairInviteModal />, store);

    const allow = await screen.findByRole('button', { name: 'Allow Full Access' });
    expect(screen.getByText(SHARED_DISCLOSURE)).toBeTruthy();
    expect(approvalField('agent-id')?.textContent).toBe(incoming.invite.agent_user_id);
    expect(approvalField('shared-warning')?.textContent).toBe('External operator');
    expect(approvalField('verification-code')?.textContent).toBe(incoming.invite.sas_code);
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(
      incoming.invite.agent_user_id
    );
    expect(mocks.approveIncomingPairInvite).not.toHaveBeenCalled();
    mocks.approveIncomingPairInvite.mockResolvedValueOnce(makeSnapshot({ userId: SHARED_VIEWER }));
    fireEvent.click(allow);
    await waitFor(() =>
      expect(mocks.approveIncomingPairInvite).toHaveBeenCalledWith(
        mocks.mx,
        incoming,
        expect.any(Function),
        'full',
        undefined
      )
    );
  });

  it('does not show an invite for the same Matrix ID at another homeserver', () => {
    const access = makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([]);
    const store = createStore();
    store.set(incomingPairInviteAtom, {
      ...sampleIncoming,
      invite: { ...sampleIncoming.invite, homeserver: 'https://other.example.org' },
    });
    renderWithStore(<IncomingPairInviteModal />, store);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(access.status).not.toHaveBeenCalled();
  });

  it('renders requester, 6-digit SAS code, Full Access disclosure, and handles decline', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(incomingPairInviteAtom, sampleIncoming);
    renderWithStore(<IncomingPairInviteModal />, store);

    expect(
      await screen.findByRole('dialog', {
        name: /^Pairing request\s*:\s*code\s*,\s*Chrome on Mac$/,
      })
    ).toBeTruthy();
    const code = screen.getByTestId('incoming-sas-code');
    expect(code).toBe(approvalField('verification-code'));
    expect(code.textContent).toBe('654321');
    expect(code.parentElement).toBe(screen.getByText('Verification code:'));
    expectIdentity();
    const disclosure = screen.getByText(
      'code can see your screen, control every app, and run shell commands as your macOS user, including after restart. MindRoom won’t ask each time. macOS may still ask about screen access. Stop anytime from the menu bar.'
    );
    const grant = screen.getByRole('button', { name: 'Allow Full Access' });
    const scroll = disclosure.closest('[data-y-scrollbar-width]');
    expect(scroll?.contains(grant)).toBe(true);
    expect(
      disclosure.compareDocumentPosition(grant) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => {
      expect(mocks.declineIncomingPairInvite).toHaveBeenCalledWith(mocks.mx, sampleIncoming, store);
    });
  });

  it('shows a decline send failure after the invite has been consumed', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([]);
    const store = createStore();
    store.set(incomingPairInviteAtom, sampleIncoming);
    mocks.declineIncomingPairInvite.mockImplementationOnce(async () => {
      store.set(incomingPairInviteAtom, null);
      throw new Error('Could not notify Chrome on Mac.');
    });
    renderWithStore(<IncomingPairInviteModal />, store);
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not notify Chrome on Mac.');
    expectIdentity();
    expect(screen.queryByRole('button', { name: 'Decline' })).toBeNull();
  });

  it.each(['GUI', 'shell-only'])(
    'scopes the incoming direct screen check to the %s paired account',
    async (policy) => {
      const access = makeDesktopAccessMock(makeSnapshot({ allowedAppIds: [] }));
      mocks.mx = makeRoomClient([]);
      mocks.approveIncomingPairInvite.mockResolvedValueOnce(makeSnapshot());

      const store = createStore();
      store.set(incomingPairInviteAtom, sampleIncoming);
      renderWithStore(<IncomingPairInviteModal />, store);

      const allow = await screen.findByRole('button', { name: 'Allow Full Access' });
      expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
      if (policy === 'GUI') {
        fireEvent.click(allow);
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
        fireEvent.click(screen.getByRole('button', { name: 'Allow with limits' }));
      }
      await waitFor(() => {
        expect(mocks.approveIncomingPairInvite).toHaveBeenCalledWith(
          mocks.mx,
          sampleIncoming,
          expect.any(Function),
          policy === 'GUI' ? 'full' : 'restricted',
          policy === 'GUI' ? undefined : expect.objectContaining({ allowedAppIds: [] })
        );
      });
      expect(
        await screen.findByText('Shell ready - Waiting for macOS screen & input permissions')
      ).toBeTruthy();
      expectIdentity();
      expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
      const controller = {
        ...sampleIncoming.invite.controller,
        controller_key: 'ctrl:code',
        allowed_requester_ids: ['@alice:example.org'],
        allowed_agent_names: ['code'],
      };
      const paired = makeSnapshot({
        allowedAppIds: policy === 'GUI' ? ['primary-screen'] : [],
        accessibility: 'granted',
        screenRecording: 'granted',
        controllers: [controller],
      });
      pushSnapshot({
        ...withOtherGuiAccount(paired, controller),
        permissions: { ...paired.permissions, direct_capture_check_supported: true },
      });
      if (policy === 'GUI') {
        expect(await screen.findByRole('button', { name: 'Check now' })).toBeTruthy();
      } else {
        expect(screen.getByText('Restricted access active on this Mac.')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
      }
      expect(access.checkDirectCapture).not.toHaveBeenCalled();
    }
  );

  it('locks dismissal while approval is pending and discloses the identity on failure', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([]);
    let failApproval!: (error: Error) => void;
    mocks.approveIncomingPairInvite.mockReturnValueOnce(
      new Promise<never>((_, reject) => {
        failApproval = reject;
      })
    );
    const store = createStore();
    store.set(incomingPairInviteAtom, sampleIncoming);
    renderWithStore(<IncomingPairInviteModal />, store);
    const allow = await screen.findByRole('button', { name: 'Allow Full Access' });
    const close = screen.getByRole('button', { name: 'Close' });
    const { clickOutsideDeactivates, escapeDeactivates } = mocks.trapOptions!;
    if (typeof clickOutsideDeactivates !== 'function' || typeof escapeDeactivates !== 'function') {
      throw new Error('Expected dynamic dismiss handlers');
    }
    fireEvent.click(allow);
    expect(close).toHaveProperty('disabled', true);
    expect(clickOutsideDeactivates(new MouseEvent('mousedown'))).toBe(false);
    expect(escapeDeactivates(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(false);
    expect(mocks.declineIncomingPairInvite).not.toHaveBeenCalled();

    failApproval(new Error('Ownership could not be verified.'));
    expect(
      await screen.findByRole('dialog', {
        name: /^Could not pair\s*:\s*code\s*,\s*Chrome on Mac$/,
      })
    ).toBeTruthy();
    expect(close).toHaveProperty('disabled', false);
    expect(approvalSummary()).toBeNull();
    expectIdentity();
  });

  it('keeps the invite identity and verification code visible when choosing limits', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(incomingPairInviteAtom, sampleIncoming);
    renderWithStore(<IncomingPairInviteModal />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Choose limits...' }));
    const sharedSection = screen.getByTestId('limits-shared-section');
    await within(sharedSection).findByRole('checkbox', { name: 'Safari' });
    expectIdentity();
    expect(screen.getByTestId('incoming-sas-code')).toBe(approvalField('verification-code'));
    expect(approvalField('agent-id')?.textContent).toBe(sampleIncoming.invite.agent_user_id);
    expect(approvalField('verification-code')).toMatchObject({ dir: 'ltr', textContent: '654321' });
    expect(
      screen.getByText('Make sure this 6-digit code matches Chrome on Mac before approving.')
    ).toBeTruthy();

    const dialog = screen.getByRole('dialog', {
      name: /^Choose limits\s*:\s*code\s*,\s*Chrome on Mac$/,
    });
    expect(dialog.classList.contains(css.ModalDialogLimits)).toBe(true);
    expect(
      within(dialog).getByText('After pairing, manage browser control in Settings → This Mac.')
    ).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Open Settings' })).toBeNull();

    const footer = dialog.querySelector('footer')!;
    expect(within(footer).getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(within(footer).getByRole('button', { name: 'Allow with limits' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Full Access until revoked' }));
    expect(within(footer).getByRole('button', { name: 'Allow Full Access' })).toBeTruthy();
  });
});

describe('paired computers in the Desktop Access modal', () => {
  const agent = { userId: '@mindroom_code:example.org', displayName: 'Code', agentName: 'code' };
  const controller = {
    controller_key: 'ctrl:code',
    user_id: agent.userId,
    device_id: 'AGENT',
    ed25519: 'KEY',
    allowed_requester_ids: ['@alice:example.org'],
    allowed_agent_names: ['code'],
  };
  const computer = (deviceId: string, label: string): DesktopPairedComputer => ({
    device_id: deviceId,
    pairing_ref: `pair-${deviceId}`,
    device_user_id: '@alice:example.org',
    paired_at_ms: 1,
    updated_at_ms: 1,
    label,
    hostname: `${deviceId.toLowerCase()}.local`,
    platform: 'darwin',
  });
  const local = computer('HELPERDEV', 'Studio');
  const travel = computer('TRAVEL', 'Travel Mac');
  const bridge = {
    ...local,
    device_user_id: '@bridge:example.org',
    pairing_ref: 'dedicated-bridge',
    label: 'Bridge Mac',
    hostname: 'bridge.local',
  };
  const roster = (...computers: DesktopPairedComputer[]): DesktopComputersResult => ({
    v: 1,
    nonce: 'test-pairing-nonce',
    agent_name: 'code',
    ok: true,
    error: null,
    multi_computer: true,
    computers,
  });
  const sharedAgent = { ...agent, userId: '@mindroom_code:mindroom.chat' };
  const open = (resumeControllerKey?: string, shared = false) => {
    const target = shared ? sharedAgent : agent;
    if (shared) {
      listing = () =>
        Response.json({
          connections: [],
          desktop_pairing_shares: [
            { user_id: target.userId, agent_name: target.agentName, namespace: '' },
          ],
        });
    }
    mocks.mx = makeRoomClient([{ userId: target.userId, name: target.displayName }], {
      viewerUserId: shared ? SHARED_VIEWER : undefined,
    });
    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: target.userId,
      agentName: target.agentName,
      resumeControllerKey,
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);
    return store;
  };
  const findRoster = () => screen.findByRole('region', { name: 'Paired computers' });

  it('hides Forget until the helper identifies this Mac, including after an exit', async () => {
    const paired = makeSnapshot({ controllers: [controller] });
    const access = makeDesktopAccessMock(paired);
    let finishStatus!: () => void;
    vi.mocked(access.status).mockReturnValueOnce(
      new Promise((resolve) => {
        finishStatus = () => resolve({ ok: true, value: paired });
      })
    );
    mocks.listAgentPairedComputers.mockResolvedValue(roster(local, travel));
    mocks.disconnectAgentFromThisMac.mockResolvedValueOnce('disconnected');
    open();

    const initialRoster = within(await findRoster());
    expect(initialRoster.getByText('Studio')).toBeTruthy();
    expect(initialRoster.queryAllByRole('button', { name: 'Forget' })).toHaveLength(0);
    await act(async () => finishStatus());
    const expectKnownPairings = async () => {
      const region = within(await findRoster());
      expect(
        region.getByRole('button', { name: 'Disconnect', description: 'Studio' })
      ).toBeTruthy();
      expect(
        region.getByRole('button', { name: 'Forget', description: /^Travel Mac / })
      ).toBeTruthy();
    };
    await expectKnownPairings();

    pushSnapshot({ ...paired, accounts: {}, accountsKnown: false, helperRunning: false });
    const recoveringRoster = within(await findRoster());
    expect(recoveringRoster.getByText('Studio')).toBeTruthy();
    expect(recoveringRoster.queryAllByRole('button', { name: 'Forget' })).toHaveLength(0);

    pushSnapshot(paired);
    await expectKnownPairings();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect', description: 'Studio' }));
    });
    expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      'ctrl:code',
      agent.userId,
      'code',
      local
    );
    expect(mocks.forgetRemoteAgentComputer).not.toHaveBeenCalled();
  });

  it('allows Forget when the idle helper has no saved accounts', async () => {
    makeDesktopAccessMock({
      ...makeSnapshot(),
      accounts: {},
      helperRunning: false,
      helperVersion: null,
    });
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(travel))
      .mockResolvedValueOnce(roster());
    open();

    fireEvent.click(within(await findRoster()).getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(screen.queryByText('Travel Mac')).toBeNull());
    expect(mocks.forgetRemoteAgentComputer).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      agent.userId,
      'code',
      travel
    );
  });

  it('revokes access on This Mac while a roster refresh is still waiting for the agent', async () => {
    const access = makeDesktopAccessMock(makeSnapshot({ controllers: [controller] }));
    const { disconnectAgentFromThisMac } = await vi.importActual<
      typeof import('./desktopComputerManagement')
    >('./desktopComputerManagement');
    mocks.disconnectAgentFromThisMac.mockImplementationOnce(disconnectAgentFromThisMac);
    mocks.disconnectAgentComputer.mockResolvedValue({ ok: true });
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(local, travel))
      .mockReturnValueOnce(new Promise(() => {}));
    open();

    const region = within(await findRoster());
    expect(region.getByText('This Mac')).toBeTruthy();
    fireEvent.click(region.getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(mocks.listAgentPairedComputers).toHaveBeenCalledTimes(2));
    expect(region.getByRole('button', { name: 'Forget' })).toHaveProperty('disabled', true);
    expect(
      region
        .getByRole('button', { name: 'Rename', description: 'Travel Mac' })
        .getAttribute('aria-disabled')
    ).toBe('true');

    const disconnect = region.getByRole('button', { name: 'Disconnect', description: 'Studio' });
    expect(disconnect).toHaveProperty('disabled', false);
    await act(async () => {
      fireEvent.click(disconnect);
      expect(access.removeController).toHaveBeenCalledExactlyOnceWith(
        controller.controller_key,
        ACCOUNT_KEY
      );
    });
  });

  it('revokes local access from the footer before the first post-pair roster arrives', async () => {
    const access = makeDesktopAccessMock(makeSnapshot());
    const paired = makeSnapshot({ controllers: [controller] });
    mockPairAndPush(paired);
    const { disconnectAgentFromThisMac } = await vi.importActual<
      typeof import('./desktopComputerManagement')
    >('./desktopComputerManagement');
    mocks.disconnectAgentFromThisMac.mockImplementationOnce(disconnectAgentFromThisMac);
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(travel))
      .mockReturnValue(new Promise(() => {}));
    open();
    expect(within(await findRoster()).getByText('Travel Mac')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Allow Full Access' }));
    await waitFor(() => expect(mocks.listAgentPairedComputers).toHaveBeenCalledTimes(2));

    const disconnect = screen.getByRole('button', { name: 'Disconnect' });
    expect(disconnect).toHaveProperty('disabled', false);
    await act(async () => {
      fireEvent.click(disconnect);
      expect(access.removeController).toHaveBeenCalledExactlyOnceWith(
        controller.controller_key,
        ACCOUNT_KEY
      );
    });
  });

  it('shows a failed first roster read rather than an empty roster and can retry', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce({
        v: 1,
        nonce: 'test-pairing-nonce',
        agent_name: 'code',
        ok: false,
        error: 'Agent is restarting',
      })
      .mockResolvedValueOnce(roster(travel));
    open();

    const region = within(await findRoster());
    expect(region.getByRole('alert').textContent).toBe('Could not load paired computers.');
    expect(region.queryByText('No paired computers listed.')).toBeNull();
    fireEvent.click(region.getByRole('button', { name: 'Try again' }));
    expect(await region.findByText('Travel Mac')).toBeTruthy();
    expect(region.queryByRole('alert')).toBeNull();
  });

  it('does not show a roster error or Retry for a known single-computer agent', async () => {
    makeDesktopAccessMock(makeSnapshot({ controllers: [controller] }));
    mocks.agentComputerCapability.mockReturnValue('legacy');
    let failRead!: (error: Error) => void;
    mocks.listAgentPairedComputers.mockReturnValueOnce(
      new Promise((_, reject) => {
        failRead = reject;
      })
    );
    open();

    await waitFor(() => expect(mocks.listAgentPairedComputers).toHaveBeenCalledOnce());
    await act(async () => failRead(new Error('Agent timed out')));
    expect(screen.queryByRole('region', { name: 'Paired computers' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toHaveProperty('disabled', false);
  });

  it.each(['unknown', 'multi'] as const)(
    'offers %s agents a roster retry with the appropriate timeout message',
    async (capability) => {
      makeDesktopAccessMock(makeSnapshot());
      mocks.agentComputerCapability.mockReturnValue(capability);
      mocks.listAgentPairedComputers
        .mockRejectedValueOnce(new Error('Agent timed out'))
        .mockResolvedValueOnce(roster(travel));
      open();

      const region = within(await findRoster());
      if (capability === 'multi') {
        expect(region.getByRole('alert').textContent).toBe('Could not load paired computers.');
      } else {
        expect(region.queryByRole('alert')).toBeNull();
        expect(region.getByText('No response from the agent about paired computers.')).toBeTruthy();
      }
      fireEvent.click(region.getByRole('button', { name: 'Try again' }));
      expect(await region.findByText('Travel Mac')).toBeTruthy();
      expect(region.queryByRole('button', { name: 'Try again' })).toBeNull();
    }
  );

  it('keeps stale rows and usable local Disconnect when a refresh fails, and recovers on Retry', async () => {
    const access = makeDesktopAccessMock(makeSnapshot({ controllers: [controller] }));
    const { disconnectAgentFromThisMac } = await vi.importActual<
      typeof import('./desktopComputerManagement')
    >('./desktopComputerManagement');
    mocks.disconnectAgentFromThisMac.mockImplementationOnce(disconnectAgentFromThisMac);
    mocks.disconnectAgentComputer.mockReturnValueOnce(new Promise(() => {}));
    let finishRetry!: (reply: DesktopComputersResult) => void;
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(local, travel))
      .mockRejectedValueOnce(new Error('Agent timed out'))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishRetry = resolve;
        })
      );
    open();

    const region = within(await findRoster());
    fireEvent.click(region.getByRole('button', { name: 'Forget' }));
    expect(await region.findByText('Could not load paired computers.')).toBeTruthy();
    expect(region.getByText('Travel Mac')).toBeTruthy();
    expect(region.getByRole('button', { name: 'Forget' })).toHaveProperty('disabled', true);
    const rename = region.getByRole('button', { name: 'Rename', description: 'Travel Mac' });
    expect(rename.matches(':disabled,[aria-disabled="true"]')).toBe(true);
    fireEvent.click(rename);
    expect(region.queryByRole('textbox')).toBeNull();
    const disconnect = region.getByRole('button', { name: 'Disconnect' });
    expect(disconnect).toHaveProperty('disabled', false);

    fireEvent.click(region.getByRole('button', { name: 'Try again' }));
    await act(async () => {
      fireEvent.click(disconnect);
      expect(access.removeController).toHaveBeenCalledExactlyOnceWith(
        controller.controller_key,
        ACCOUNT_KEY
      );
    });
    await act(async () => finishRetry(roster(local, { ...travel, label: 'Reconnected Mac' })));
    expect(region.getByText('Reconnected Mac')).toBeTruthy();
    expect(region.queryByRole('alert')).toBeNull();
  });

  it.each(['Cancel', 'Save', 'Escape'])('returns focus to Rename after %s', async (action) => {
    makeDesktopAccessMock(makeSnapshot({ controllers: [controller] }));
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(local, travel))
      .mockReturnValue(new Promise(() => {}));
    open();
    const region = within(await findRoster());
    const rename = () => region.getByRole('button', { name: 'Rename', description: 'Travel Mac' });
    fireEvent.click(rename());
    const input = region.getByRole('textbox', { name: 'Computer name' });
    expect(document.activeElement).toBe(input);
    if (action === 'Escape') {
      fireEvent.change(input, { target: { value: 'Rename draft' } });
      expect(fireEvent.keyDown(input, { key: 'Escape', isComposing: true })).toBe(true);
      expect(document.activeElement).toBe(input);
      expect(input).toHaveProperty('value', 'Rename draft');
      const bubbledEscape = vi.fn();
      document.addEventListener('keydown', bubbledEscape, { once: true });
      try {
        expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false);
        expect(bubbledEscape).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener('keydown', bubbledEscape);
      }
      expect(region.queryByRole('textbox')).toBeNull();
      expect(mocks.renameAgentComputerPairing).not.toHaveBeenCalled();
    } else {
      await act(async () => fireEvent.click(region.getByRole('button', { name: action })));
    }
    expect(document.activeElement).toBe(rename());
  });

  it('disables Allow Full Access without showing pairing progress during a roster mutation', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.listAgentPairedComputers.mockResolvedValueOnce(roster(travel));
    mocks.forgetRemoteAgentComputer.mockReturnValueOnce(new Promise(() => {}));
    open();

    fireEvent.click(within(await findRoster()).getByRole('button', { name: 'Forget' }));
    const allow = screen.getByRole('button', { name: 'Allow Full Access' });
    expect(allow).toHaveProperty('disabled', true);
    expect(allow.querySelector('svg')).toBeNull();
  });

  it.each(['success', 'timeout'] as const)(
    'refreshes the open roster after incoming relay approval (%s)',
    async (result) => {
      const access = makeDesktopAccessMock(makeSnapshot());
      const paired = makeSnapshot({ controllers: [controller] });
      vi.mocked(access.pair).mockResolvedValueOnce({
        ok: true,
        value: {
          controllerKey: controller.controller_key,
          deviceId: local.device_id,
          deviceEd25519: 'helper-key',
          verification: 'verification',
          confirmationCommand: 'confirmation',
          snapshot: paired,
        },
      });
      vi.mocked(access.finishSetup).mockImplementationOnce(async () => {
        publishSnapshot(paired);
        return { ok: true, value: paired };
      });
      mocks.exchangeOverOlm.mockResolvedValueOnce({ reply: { ok: true } });
      mocks.listAgentPairedComputers.mockResolvedValueOnce(roster(travel));
      if (result === 'success') {
        mocks.listAgentPairedComputers.mockResolvedValueOnce(roster(travel, local));
      } else {
        mocks.listAgentPairedComputers.mockRejectedValueOnce(new Error('Agent timed out'));
        const { disconnectAgentFromThisMac } = await vi.importActual<
          typeof import('./desktopComputerManagement')
        >('./desktopComputerManagement');
        mocks.disconnectAgentFromThisMac.mockImplementationOnce(disconnectAgentFromThisMac);
      }
      const store = open();
      expect(within(await findRoster()).queryByText('This Mac')).toBeNull();

      const { approveIncomingPairInvite } =
        await vi.importActual<typeof import('./macPairInvite')>('./macPairInvite');
      await act(async () => {
        await approveIncomingPairInvite(
          mocks.mx,
          sampleIncoming,
          vi.fn(),
          'full',
          undefined,
          {},
          store
        );
      });

      expect(mocks.listAgentPairedComputers).toHaveBeenCalledTimes(2);
      const region = within(await findRoster());
      if (result === 'success') {
        expect(region.getByText('This Mac')).toBeTruthy();
      } else {
        expect(region.getByText('Travel Mac')).toBeTruthy();
        expect(region.getByRole('alert').textContent).toBe('Could not load paired computers.');
        expect(region.getByRole('button', { name: 'Try again' })).toBeTruthy();
        expect(screen.queryByText(/This Mac is no longer paired/)).toBeNull();
        expect(screen.queryByRole('button', { name: 'Pair this Mac again' })).toBeNull();
        const disconnect = screen.getByRole('button', { name: 'Disconnect' });
        expect(disconnect).toHaveProperty('disabled', false);
        await act(async () => {
          fireEvent.click(disconnect);
          expect(access.removeController).toHaveBeenCalledExactlyOnceWith(
            controller.controller_key,
            ACCOUNT_KEY
          );
        });
      }
    }
  );

  it('shows ready and stopped shell-only status without macOS permissions alongside a GUI account', async () => {
    const shellOnly = { controllers: [controller], allowedAppIds: [] };
    const localShell = makeSnapshot({
      ...shellOnly,
      accessibility: 'granted',
      screenRecording: 'granted',
    });
    makeDesktopAccessMock({
      ...withOtherGuiAccount(localShell, controller),
      permissions: { ...localShell.permissions, direct_capture_check_supported: true },
    });
    mocks.listAgentPairedComputers.mockResolvedValue(roster(local));
    open();

    expect(await screen.findByRole('button', { name: 'Edit limits...' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
    expect(screen.queryByText('Accessibility')).toBeNull();
    expect(screen.queryByText('Screen Recording')).toBeNull();
    pushSnapshot(withOtherGuiAccount(makeSnapshot(shellOnly), controller));
    expect(screen.queryByRole('button', { name: 'Allow Accessibility' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Allow Screen Recording' })).toBeNull();
    expect(screen.queryByText(/Waiting for macOS screen & input permissions/)).toBeNull();
    expect(screen.getByText('Shell ready')).toBeTruthy();

    const stopped = makeSnapshot({ ...shellOnly, bridgeState: 'stopped', shellReady: false });
    pushSnapshot(withOtherGuiAccount(stopped, controller));
    expect(screen.getByText('Stopped')).toBeTruthy();
    expect(screen.queryByText('Shell ready')).toBeNull();
    expect(screen.queryByText('macOS Permissions')).toBeNull();
    expect(screen.queryByText(/Waiting for macOS screen & input permissions/)).toBeNull();
  });

  it('preserves Full Access status in Manage with screen access off', async () => {
    const screenOff = {
      controllers: [controller],
      consent: { [controller.controller_key]: { mode: 'full', grantedAt: 1000 } },
      allowedAppIds: [],
    } satisfies SnapshotOverrides;
    const paused = makeSnapshot({
      ...screenOff,
      accessibility: 'granted',
      screenRecording: 'granted',
      bridgeState: 'observe_only',
    });
    makeDesktopAccessMock(paused);
    open();

    expect(await screen.findByText('Control paused')).toBeTruthy();
    expect(screen.queryByText('Shell ready')).toBeNull();
    expect(screen.queryByText('Screen Recording')).toBeNull();

    pushSnapshot(makeSnapshot({ ...screenOff, bridgeState: 'observe_only' }));
    expect(screen.getByText('Shell ready')).toBeTruthy();
    expect(screen.queryByText(/Waiting for macOS screen & input permissions/)).toBeNull();

    pushSnapshot(
      makeSnapshot({
        ...screenOff,
        accessibility: 'granted',
        screenRecording: 'granted',
        bridgeState: 'stopped',
        shellReady: false,
      })
    );
    expect(screen.getByText('Stopped')).toBeTruthy();
    expect(screen.queryByText('Control paused')).toBeNull();
  });

  it('shows Stopped in Manage when the restricted GUI bridge faults with permissions granted', async () => {
    const guiReady = {
      controllers: [controller],
      accessibility: 'granted',
      screenRecording: 'granted',
    } satisfies SnapshotOverrides;
    makeDesktopAccessMock(makeSnapshot(guiReady));
    open();

    expect(await screen.findByText('Restricted access active on this Mac.')).toBeTruthy();

    pushSnapshot(makeSnapshot({ ...guiReady, bridgeState: 'faulted', shellReady: false }));
    expect(screen.getByText('Stopped')).toBeTruthy();
    expect(screen.queryByText('Restricted access active on this Mac.')).toBeNull();
  });

  it('shows live Restricted access status in Manage for a folder-only account', async () => {
    const foldersOnly = {
      controllers: [controller],
      allowedAppIds: [],
      fileRoots: ['/Users/alice/Notes'],
      shellEnabled: false,
    } satisfies SnapshotOverrides;
    makeDesktopAccessMock(makeSnapshot({ ...foldersOnly, bridgeState: 'observe_only' }));
    open();

    expect(await screen.findByText('Restricted access active on this Mac.')).toBeTruthy();
    expect(screen.queryByText('Shell ready')).toBeNull();
    expect(screen.queryByText(/Waiting for macOS screen & input permissions/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Allow Accessibility' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Allow Screen Recording' })).toBeNull();

    pushSnapshot(makeSnapshot({ ...foldersOnly, bridgeState: 'stopped' }));
    expect(screen.getByText('Stopped')).toBeTruthy();
    expect(screen.queryByText('Restricted access active on this Mac.')).toBeNull();
  });

  it('shows pairing progress and defers the direct screen check while enabled policy is still finishing', async () => {
    const access = makeDesktopAccessMock(makeSnapshot());
    let finishPair!: (snapshot: DesktopAccessSnapshot) => void;
    mocks.pairAgentOnThisMac.mockReturnValueOnce(
      new Promise<DesktopAccessSnapshot>((resolve) => {
        finishPair = resolve;
      })
    );
    let finishRoster!: (reply: DesktopComputersResult) => void;
    mocks.listAgentPairedComputers.mockResolvedValueOnce(roster(travel)).mockReturnValueOnce(
      new Promise((resolve) => {
        finishRoster = resolve;
      })
    );
    open();

    expect(within(await findRoster()).getByText('Travel Mac')).toBeTruthy();
    const allow = screen.getByRole('button', { name: 'Allow Full Access' });
    fireEvent.click(allow);
    expect(allow.querySelector('svg')).toBeTruthy();
    pushSnapshot(makeSnapshot({ controllers: [{ ...controller, pairing_id: null }] }));

    expect(screen.getByTestId('desktop-access-agent-id')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Contacting code...');
    expect(screen.queryByText(/This Mac is no longer paired/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pair this Mac again' })).toBeNull();

    const ready = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'granted',
      controllers: [controller],
    });
    const paired = {
      ...ready,
      permissions: { ...ready.permissions, direct_capture_check_supported: true as const },
    };
    pushSnapshot(paired);

    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
    await act(async () => {
      publishSnapshot(paired);
      finishPair(paired);
    });
    expect(screen.queryByText('Contacting code...')).toBeNull();
    const check = screen.getByRole('button', {
      name: 'Check now',
      description:
        'Only checks the window list on this Mac. Nothing is saved or shared. macOS may ask now, on the first screenshot, or later.',
    });
    expect(screen.getByText('Accessibility')).toBeTruthy();
    expect(screen.getByText('Screen Recording')).toBeTruthy();
    expect(screen.getAllByText('Allowed')).toHaveLength(2);
    expect(screen.queryByText('Keyboard and mouse control allowed.')).toBeNull();
    expect(screen.queryByText('Enabled in macOS.')).toBeNull();
    expect(access.checkDirectCapture).not.toHaveBeenCalled();
    vi.mocked(access.checkDirectCapture).mockResolvedValueOnce({
      ok: false,
      code: 'helper_error',
      message: 'Denied',
    });
    fireEvent.click(check);
    expect(await screen.findByText(/Couldn’t check the window list/)).toBeTruthy();
    fireEvent.click(check);
    expect(await screen.findByText(/Window list checked/)).toBeTruthy();
    expect(screen.queryByText(/This Mac is no longer paired/)).toBeNull();

    await act(async () => finishRoster(roster(travel, local)));
    expect(within(await findRoster()).getByText('This Mac')).toBeTruthy();
  });

  const repairCases = [
    {
      mode: 'restricted',
      shared: false,
      others: [],
      otherLocalControllers: [],
      newController: controller,
      resume: true,
      warning:
        'This Mac is no longer paired with this agent. Pairing again or disconnecting removes this stale entry and clears saved local settings on this Mac.',
    },
    {
      mode: 'full',
      shared: false,
      others: [travel],
      otherLocalControllers: [
        {
          ...controller,
          controller_key: 'ctrl:review',
          user_id: '@mindroom_review:example.org',
          device_id: 'REVIEW',
          allowed_agent_names: ['review'],
        } satisfies DesktopAccessControllerConfig,
      ],
      newController: {
        ...controller,
        controller_key: 'ctrl:rotated',
        device_id: 'ROTATED',
        ed25519: 'NEW_KEY',
      },
      resume: false,
      warning:
        'This Mac is no longer paired with this agent. Pairing again or disconnecting removes this stale entry so you can reconnect.',
    },
  ] as const;
  it.each([...repairCases, { ...repairCases[1], shared: true }])(
    'removes the stale controller on Pair this Mac again before fresh $mode consent (shared: $shared)',
    async ({ mode, others, otherLocalControllers, newController, resume, shared, warning }) => {
      const viewerUserId = shared ? SHARED_VIEWER : '@alice:example.org';
      const agentUserId = shared ? sharedAgent.userId : agent.userId;
      const accountKey = desktopAccountKey('https://matrix.example.org', viewerUserId);
      const scopeController = (entry: DesktopAccessControllerConfig) => ({
        ...entry,
        allowed_requester_ids: [viewerUserId],
      });
      const staleController = scopeController({ ...controller, user_id: agentUserId });
      const replacement = scopeController({ ...newController, user_id: agentUserId });
      const unrelated = otherLocalControllers.map(scopeController);
      const localComputer = { ...local, device_user_id: viewerUserId };
      const sharedSettings = {
        fileRoots: ['/Users/alice/Projects'],
        browserConfigured: true,
      };
      const stale = makeSnapshot({
        ...sharedSettings,
        userId: viewerUserId,
        controllers: [staleController, ...unrelated],
        consent: { [controller.controller_key]: { mode: 'full', grantedAt: 1 } },
      });
      const afterRemoval = makeSnapshot({
        userId: viewerUserId,
        controllers: unrelated,
        ...(unrelated.length > 0
          ? sharedSettings
          : {
              enabled: false,
              allowedAppIds: [],
              fileRoots: [],
              shellEnabled: false,
              bridgeState: 'stopped',
              browserConfigured: false,
            }),
      });
      const access = makeDesktopAccessMock(stale);
      let finishRemoval!: () => void;
      vi.mocked(access.removeController)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishRemoval = () => {
                vi.mocked(access.status).mockResolvedValue({ ok: true, value: afterRemoval });
                publishSnapshot(afterRemoval);
                resolve({ ok: true, value: afterRemoval });
              };
            })
        )
        .mockImplementationOnce(async () => {
          publishSnapshot(afterRemoval);
          return { ok: true, value: afterRemoval };
        });
      const paired = makeSnapshot({
        ...(mode === 'full'
          ? sharedSettings
          : { shellEnabled: false, browserConfigured: false, bridgeState: 'observe_only' }),
        userId: viewerUserId,
        controllers: [replacement, ...unrelated],
      });
      const { pairAgentOnThisMac } = await vi.importActual<
        typeof import('./desktopAccessController')
      >('./desktopAccessController');
      mocks.pairAgentOnThisMac.mockImplementationOnce(pairAgentOnThisMac);
      mocks.requestAgentSetupOffer.mockResolvedValueOnce({
        offer: {
          v: 1,
          nonce: 'offer',
          agent_name: 'code',
          eligible: true,
          homeserver: 'https://matrix.example.org',
          user_id: viewerUserId,
          code: 'pair-token',
          cloudflare_access: false,
          multi_computer: true,
          error: null,
        },
        controller: replacement,
      });
      mocks.confirmAgentPairing.mockResolvedValueOnce({
        v: 1,
        nonce: 'confirmed',
        agent_name: 'code',
        ok: true,
        error: null,
      });
      vi.mocked(access.pair).mockResolvedValueOnce({
        ok: true,
        value: {
          controllerKey: replacement.controller_key,
          deviceId: localComputer.device_id,
          deviceEd25519: 'helper-key',
          verification: 'verification',
          confirmationCommand: 'confirmation',
          snapshot: paired,
        },
      });
      vi.mocked(access.finishSetup).mockImplementationOnce(async () => {
        publishSnapshot(paired);
        return { ok: true, value: paired };
      });
      const { disconnectAgentFromThisMac } = await vi.importActual<
        typeof import('./desktopComputerManagement')
      >('./desktopComputerManagement');
      mocks.disconnectAgentFromThisMac.mockImplementationOnce(disconnectAgentFromThisMac);
      mocks.disconnectAgentComputer.mockResolvedValueOnce({ ok: true });
      mocks.listAgentPairedComputers
        .mockResolvedValueOnce(roster(...others))
        .mockResolvedValueOnce(roster(...others, localComputer))
        .mockResolvedValueOnce(roster(...others));
      open(resume ? staleController.controller_key : undefined, shared);

      const missingWarning = await screen.findByText(
        /^This Mac is no longer paired with this agent/
      );
      expect(missingWarning.textContent).toBe(warning);
      if (shared) expect(screen.getByText(SHARED_DISCLOSURE)).toBeTruthy();
      const pairAgain = screen.getByRole('button', { name: 'Pair this Mac again' });
      const disconnect = screen.getByRole('button', { name: 'Disconnect' });
      expect(screen.queryByRole('button', { name: 'Edit limits...' })).toBeNull();
      fireEvent.click(pairAgain);
      expect(access.removeController).toHaveBeenCalledExactlyOnceWith(
        staleController.controller_key,
        accountKey
      );
      expect(pairAgain).toHaveProperty('disabled', true);
      expect(pairAgain.querySelector('svg')).toBeTruthy();
      expect(disconnect).toHaveProperty('disabled', true);
      expect(disconnect.querySelector('svg')).toBeNull();
      expect(access.beginSetup).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Allow Full Access' })).toBeNull();

      act(() => finishRemoval());
      const allow = await screen.findByRole('button', { name: 'Allow Full Access' });
      if (shared) expect(screen.getByText(SHARED_DISCLOSURE)).toBeTruthy();
      const limits = screen.getByRole('button', { name: 'Choose limits...' });
      if (others.length) expect(within(await findRoster()).getByText('Travel Mac')).toBeTruthy();
      expect(mocks.pairAgentOnThisMac).not.toHaveBeenCalled();
      if (mode === 'full') {
        fireEvent.click(allow);
      } else {
        fireEvent.click(limits);
        fireEvent.click(screen.getByRole('button', { name: 'Allow with limits' }));
      }

      expect(await screen.findByText('This Mac')).toBeTruthy();
      expect(access.pair).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          controller: {
            userId: agentUserId,
            deviceId: replacement.device_id,
            ed25519: replacement.ed25519,
          },
        }),
        accountKey
      );
      expect(access.finishSetup).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          controllerKey: replacement.controller_key,
          mode,
          ...(mode === 'restricted' ? { fileRoots: [], shellEnabled: false } : {}),
        }),
        accountKey
      );
      expect(access.updateLimits).not.toHaveBeenCalled();
      expect(mocks.disconnectAgentFromThisMac).not.toHaveBeenCalled();

      fireEvent.click(within(await findRoster()).getByRole('button', { name: 'Disconnect' }));
      await waitFor(() => expect(screen.queryByText('This Mac')).toBeNull());
      expect(vi.mocked(access.removeController).mock.calls).toEqual([
        [staleController.controller_key, accountKey],
        [replacement.controller_key, accountKey],
      ]);
      expect(screen.getByRole('button', { name: 'Allow Full Access' })).toHaveProperty(
        'disabled',
        false
      );
    }
  );

  it.each(['Forget', 'Rename'])(
    'refreshes after a stale pairing on %s without replaying it',
    async (action) => {
      const mutate =
        action === 'Forget' ? mocks.forgetRemoteAgentComputer : mocks.renameAgentComputerPairing;
      mutate.mockRejectedValueOnce(
        new DesktopComputerMutationError('Stale pairing reference', 'computer_not_found')
      );
      const current = { ...travel, pairing_ref: 'new-ref', label: 'Reconnected Mac' };
      let finishRefresh!: (reply: DesktopComputersResult) => void;
      mocks.listAgentPairedComputers
        .mockResolvedValueOnce(roster(travel))
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finishRefresh = resolve;
          })
        )
        .mockResolvedValueOnce(roster());
      open();

      const submit = (region: HTMLElement) => {
        fireEvent.click(within(region).getByRole('button', { name: action }));
        if (action === 'Rename') {
          fireEvent.change(within(region).getByRole('textbox'), {
            target: { value: 'Updated name' },
          });
          fireEvent.click(within(region).getByRole('button', { name: 'Save' }));
        }
      };
      const region = await findRoster();
      submit(region);
      expect(
        await screen.findByText(
          'The pairing changed. Check the paired computers list and try again.'
        )
      ).toBeTruthy();
      expect(mutate.mock.calls[0]?.[3]).toEqual(travel);
      expect(
        within(region).getByRole('button', { name: action === 'Rename' ? 'Save' : action })
      ).toHaveProperty('disabled', true);
      await waitFor(() => expect(mocks.listAgentPairedComputers).toHaveBeenCalledTimes(2));

      await act(async () => finishRefresh(roster(current)));
      expect(within(region).getByText('Reconnected Mac')).toBeTruthy();
      expect(mutate).toHaveBeenCalledOnce();
      submit(region);
      await waitFor(() => expect(screen.queryByText('Reconnected Mac')).toBeNull());
      expect(mutate.mock.calls[1]?.[3]).toEqual(current);
    }
  );

  it('offers additive pairing when another account has the same device ID', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mockPairAndPush(makeSnapshot({ controllers: [controller] }));
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(bridge))
      .mockResolvedValueOnce(roster(bridge, local));
    open();

    expect(await screen.findByText(/Pairing this Mac adds it alongside/)).toBeTruthy();
    expect(within(await findRoster()).getByText('Bridge Mac')).toBeTruthy();
    expect(screen.queryByText('This Mac')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Allow Full Access' }));

    expect(await screen.findByText('This Mac')).toBeTruthy();
    expect(within(await findRoster()).getByText('Bridge Mac')).toBeTruthy();
    expect(mocks.listAgentPairedComputers).toHaveBeenCalledTimes(2);
  });

  it('disconnects only the local pairing when a dedicated bridge shares its device ID', async () => {
    makeDesktopAccessMock(makeSnapshot({ controllers: [controller] }));
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(bridge, local))
      .mockResolvedValueOnce(roster(bridge))
      .mockResolvedValueOnce(roster());
    mocks.disconnectAgentFromThisMac.mockImplementationOnce(async () => {
      publishSnapshot(makeSnapshot());
      return 'disconnected';
    });
    open();

    const region = await findRoster();
    expect(within(region).getAllByText('This Mac')).toHaveLength(1);
    expect(
      within(region).getByRole('button', { name: 'Forget', description: /^Bridge Mac / })
    ).toBeTruthy();
    fireEvent.click(
      within(region).getByRole('button', { name: 'Disconnect', description: 'Studio' })
    );

    await waitFor(() => expect(screen.queryByText('Studio')).toBeNull());
    expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      'ctrl:code',
      agent.userId,
      'code',
      local
    );
    expect(screen.getByText('Bridge Mac')).toBeTruthy();
    expect(screen.queryByText('This Mac')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Forget', description: /^Bridge Mac / }));
    await waitFor(() => expect(screen.queryByText('Bridge Mac')).toBeNull());
    expect(mocks.forgetRemoteAgentComputer).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      agent.userId,
      'code',
      bridge
    );
    expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledOnce();
  });

  it('renames one row, forgets another, and sends only the local pairing target to local Disconnect', async () => {
    makeDesktopAccessMock(makeSnapshot({ controllers: [controller] }));
    const spare = computer('SPARE', 'Spare Mac');
    const cleared = { ...travel, label: null };
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(local, travel, spare))
      .mockResolvedValueOnce(roster(local, cleared, spare))
      .mockResolvedValueOnce(roster(local, cleared))
      .mockResolvedValueOnce(roster(cleared));
    mocks.disconnectAgentFromThisMac.mockImplementationOnce(async () => {
      publishSnapshot(makeSnapshot());
      return 'disconnected';
    });
    open();

    const region = await findRoster();
    const renameTravel = () =>
      within(region).getByRole('button', { name: 'Rename', description: 'Travel Mac' });
    fireEvent.click(renameTravel());
    fireEvent.click(within(region).getByRole('button', { name: 'Cancel' }));
    expect(mocks.renameAgentComputerPairing).not.toHaveBeenCalled();
    fireEvent.click(renameTravel());
    const input = screen.getByRole('textbox', { name: 'Computer name' });
    expect(input).toHaveProperty('value', 'Travel Mac');
    const save = screen.getByRole('button', { name: 'Save' });
    fireEvent.change(input, { target: { value: '👩‍💻 Work Mac' } });
    expect(within(region).getByRole('alert').textContent).toContain('Use printable characters');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(save).toHaveProperty('disabled', true);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mocks.renameAgentComputerPairing).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '  PaIR:reserved  ' } });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(within(region).getByRole('alert').textContent).toContain('pair:');
    expect(save).toHaveProperty('disabled', true);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mocks.renameAgentComputerPairing).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '  ' } });
    expect(within(region).queryByRole('alert')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(mocks.renameAgentComputerPairing).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.queryByText('Travel Mac')).toBeNull());
    expect(mocks.renameAgentComputerPairing).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      agent.userId,
      'code',
      travel,
      null
    );
    expect(within(region).getByText('travel.local')).toBeTruthy();

    fireEvent.click(
      within(region).getByRole('button', { name: 'Forget', description: /^Spare Mac Forgetting/ })
    );
    await waitFor(() => expect(screen.queryByText('Spare Mac')).toBeNull());
    expect(mocks.forgetRemoteAgentComputer).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      agent.userId,
      'code',
      spare
    );
    expect(mocks.disconnectAgentFromThisMac).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect', description: 'Studio' }));
    await waitFor(() => expect(screen.queryByText('This Mac')).toBeNull());
    expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      'ctrl:code',
      agent.userId,
      'code',
      local
    );
    expect(within(await findRoster()).getByText('travel.local')).toBeTruthy();
  });

  it('lets This Mac finish forgetting its only row after local revocation without an agent reply', async () => {
    makeDesktopAccessMock(makeSnapshot({ controllers: [controller] }));
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(local))
      .mockResolvedValueOnce(roster(local))
      .mockResolvedValueOnce(roster());
    mocks.disconnectAgentFromThisMac.mockImplementationOnce(async () => {
      publishSnapshot(makeSnapshot());
      return 'local-only';
    });
    open();

    fireEvent.click(within(await findRoster()).getByRole('button', { name: 'Disconnect' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Access to this Mac was removed, but the agent did not confirm removal from its paired list.'
    );
    const region = await findRoster();
    expect(within(region).getByText('This Mac')).toBeTruthy();
    expect(screen.queryByText(/Pairing this Mac adds it alongside/)).toBeNull();
    const forget = () => within(region).getByRole('button', { name: 'Forget' });
    await waitFor(() => expect(forget()).toHaveProperty('disabled', false));
    fireEvent.click(forget());

    await waitFor(() => expect(screen.queryByText('Paired computers')).toBeNull());
    expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledOnce();
    expect(mocks.forgetRemoteAgentComputer).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      agent.userId,
      'code',
      local
    );
  });

  it('keeps browser pairing success when forgetting the same device ID on another account', async () => {
    mocks.macDevices = [{ device_id: 'CHAT_MAC', label: 'Studio', updated_at: 1 }];
    mocks.relayPairToMac.mockResolvedValueOnce({
      deviceId: local.device_id,
      deviceEd25519: 'helper-signing-key',
      multiComputer: true,
    });
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(bridge))
      .mockResolvedValueOnce(roster(bridge, local))
      .mockResolvedValueOnce(roster(local))
      .mockResolvedValueOnce(roster());
    open();
    await findRoster();

    fireEvent.click(screen.getByRole('button', { name: 'Send to Studio' }));
    const heading = 'code is now paired with Studio.';
    expect(await screen.findByText(heading)).toBeTruthy();
    expect(await within(await findRoster()).findByText('Studio')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Forget', description: /^Bridge Mac / }));
    await waitFor(() => expect(screen.queryByText('Bridge Mac')).toBeNull());
    expect(screen.getByText(heading)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Forget', description: /^Studio / }));
    await waitFor(() => expect(screen.queryByText('Paired computers')).toBeNull());
    expect(screen.queryByText(heading)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('lets a browser without a registered Mac forget a remote pairing', async () => {
    mocks.listAgentPairedComputers
      .mockResolvedValueOnce(roster(travel))
      .mockResolvedValueOnce(roster());
    open();

    const region = await findRoster();
    expect(within(region).getByText(/without changing settings on that computer/)).toBeTruthy();
    expect(within(region).queryByText('This Mac')).toBeNull();
    fireEvent.click(within(region).getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(screen.queryByText('Paired computers')).toBeNull());
    expect(mocks.forgetRemoteAgentComputer).toHaveBeenCalledExactlyOnceWith(
      mocks.mx,
      agent.userId,
      'code',
      travel
    );
    expect(mocks.disconnectAgentFromThisMac).not.toHaveBeenCalled();
  });

  it('aborts in-flight reads on agent switch and close and ignores a late reply', async () => {
    let finishFirst!: (reply: DesktopComputersResult) => void;
    let finishSecond!: (reply: DesktopComputersResult) => void;
    mocks.listAgentPairedComputers
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishFirst = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishSecond = resolve;
        })
      );
    const store = open();
    await waitFor(() => expect(mocks.listAgentPairedComputers).toHaveBeenCalledTimes(1));
    const firstSignal = mocks.listAgentPairedComputers.mock.calls[0]?.[3];
    await act(async () =>
      store.set(desktopAccessModalAtom, {
        agentUserId: '@mindroom_search:example.org',
        agentName: 'search',
      })
    );
    await waitFor(() => expect(mocks.listAgentPairedComputers).toHaveBeenCalledTimes(2));
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => finishFirst(roster(local)));
    expect(screen.queryByText('Studio')).toBeNull();
    expect(screen.queryByText('Paired computers')).toBeNull();

    const secondSignal = mocks.listAgentPairedComputers.mock.calls[1]?.[3];
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
    expect(secondSignal?.aborted).toBe(true);
    await act(async () => finishSecond(roster(travel)));
    expect(screen.queryByText('Travel Mac')).toBeNull();
  });
});
