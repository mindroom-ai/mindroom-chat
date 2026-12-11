import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createProfileRegistry } from './profiles';

const spies = vi.hoisted(() => ({
  access: vi.fn(() => ({ isAvailable: () => true, start: vi.fn() })),
  accessHandlers: vi.fn(),
  quickCapture: vi.fn(() => ({ toggle: vi.fn() })),
  helper: vi.fn(),
  updater: vi.fn(() => ({ readyVersion: () => undefined })),
  shortcut: vi.fn(() => true),
  power: vi.fn(),
  nativeUpdateEvent: vi.fn(),
  ipc: vi.fn<(channel: string) => void>(),
  configure: vi.fn(),
  show: vi.fn(),
}));
vi.mock('./desktopAccess', () => ({
  createDesktopAccess: spies.access,
  registerDesktopAccessHandlers: spies.accessHandlers,
}));
vi.mock('./desktopBridgeProcess', () => ({ resolveDesktopHelperBinary: vi.fn() }));
vi.mock('./quickCapture', () => ({ createQuickCapture: spies.quickCapture }));
vi.mock('./helper', () => ({
  createScreenshotHelper: spies.helper,
  resolveHelperPath: () => process.execPath,
}));
vi.mock('./updater', () => ({ isUpdaterSupported: () => true, startUpdater: spies.updater }));
vi.mock('electron-updater', () => ({ autoUpdater: {} }));
vi.mock('./authCallback', () => ({
  createAuthCallback: () => ({}),
  registerSignInHandlers: vi.fn(),
}));
vi.mock('./bundleProtocol', () => ({
  APP_ORIGIN: 'capacitor://localhost',
  registerBundleScheme: vi.fn(),
  serveBundle: vi.fn(),
}));
vi.mock('./security', () => ({
  shouldRefuseUnsandboxedAppImage: () => false,
  supportsQuickCaptureScreenshots: () => true,
  supportsSystemScreenShare: () => true,
  stripMediaRedirectAuth: vi.fn(),
  guardSession: vi.fn(),
  registerExternalOpenHandler: vi.fn(),
  setBlockedUrlRecorder: vi.fn(),
}));
vi.mock('./trackpadSwipe', () => ({ setTrackpadSwipeRecorder: vi.fn() }));
vi.mock('./ipc', () => ({ handle: spies.ipc, registerDebugModeHandler: vi.fn() }));
vi.mock('./mainWindow', () => ({
  configureMainWindow: spies.configure,
  showMainWindow: spies.show,
  getMainWindow: () => undefined,
  isQuitting: () => false,
}));
vi.mock('./desktopProfiles', () => ({
  createDesktopProfiles: () => ({
    active: () => ({}),
    menu: () => undefined,
    refresh: vi.fn(),
    register: vi.fn(),
  }),
}));

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.resetModules();
});

it.each([false, true])('isolates paths and machine-wide services (primary=%s)', async (primary) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-profile-isolation-'));
  try {
    const registry = createProfileRegistry(root);
    registry.locked(() => {
      const latest = registry.read();
      registry.write({
        ...latest,
        profiles: [
          ...latest.profiles,
          { id: 'work', name: 'Work', icon: { kind: 'preset', preset: 'teal' } },
        ],
      });
    });
    const paths = { userData: root, sessionData: root };
    const profileDir = primary ? root : registry.profileDir('work');
    const lock = vi.fn(() => {
      expect(paths).toEqual({ userData: profileDir, sessionData: profileDir });
      return true;
    });
    const app = Object.assign(new EventEmitter(), {
      isPackaged: false,
      setPath: (name: keyof typeof paths, value: string) => {
        paths[name] = value;
      },
      getPath: (name: keyof typeof paths) => paths[name],
      requestSingleInstanceLock: lock,
      whenReady: async () => undefined,
      exit: vi.fn(),
      commandLine: { hasSwitch: () => false, getSwitchValue: () => '', appendSwitch: vi.fn() },
    });
    vi.stubEnv('MINDROOM_DESKTOP_TEST', '1');
    vi.stubEnv('MINDROOM_DESKTOP_USER_DATA', root);
    process.argv = primary ? argv : [...argv, '--profile=work'];
    vi.doMock('electron', () => ({
      app,
      autoUpdater: { on: spies.nativeUpdateEvent },
      powerMonitor: { on: spies.power },
      globalShortcut: { register: spies.shortcut },
      Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
      session: { defaultSession: { enableNetworkEmulation: vi.fn() } },
    }));
    await import('./index');
    expect(lock).toHaveBeenCalledOnce();
    expect(app.exit).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(profileDir, 'running.json'))).toBe(true);
    expect(spies.show).toHaveBeenCalledOnce();
    for (const operation of [
      spies.access,
      spies.accessHandlers,
      spies.quickCapture,
      spies.helper,
      spies.updater,
      spies.shortcut,
      spies.power,
      spies.nativeUpdateEvent,
    ]) {
      expect(operation).toHaveBeenCalledTimes(primary ? 1 : 0);
    }
    expect(spies.access.mock.results[0]?.value.start.mock.calls.length ?? 0).toBe(primary ? 1 : 0);
    expect(
      spies.ipc.mock.calls.some(([channel]) => channel === 'desktop:quick-capture-screenshot')
    ).toBe(primary);
    expect(spies.ipc.mock.calls.some(([channel]) => channel === 'desktop:update-install')).toBe(
      primary
    );
    expect(spies.configure).toHaveBeenCalledWith(
      expect.objectContaining({ screenShare: true, updater: primary })
    );
    expect(spies.ipc.mock.calls.map(([channel]) => channel)).toContain('desktop:set-badge');
  } finally {
    vi.doUnmock('electron');
    fs.rmSync(root, { recursive: true, force: true });
  }
});
