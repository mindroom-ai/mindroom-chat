import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { createProfileRegistry } from './profiles';

const spies = vi.hoisted(() => ({
  available: vi.fn(() => true),
  access: vi.fn(() => ({ isAvailable: () => spies.available(), start: vi.fn() })),
  accessHandlers: vi.fn(),
  quickCapture: vi.fn(() => ({ toggle: vi.fn() })),
  helper: vi.fn(),
  updater: vi.fn(() => ({
    readyVersion: spies.readyVersion,
    check: vi.fn(),
    install: spies.install,
    stop: vi.fn(),
  })),
  readyVersion: vi.fn<() => string | undefined>(),
  install: vi.fn(),
  autoUpdater: { autoInstallOnAppQuit: false },
  shortcut: vi.fn(() => true),
  power: vi.fn(),
  nativeUpdateEvent: vi.fn(),
  ipc: vi.fn<
    (channel: string, owners: unknown, parse: unknown, run: () => Promise<unknown>) => void
  >(),
  configure: vi.fn(),
  show: vi.fn(() => ({ isMinimized: () => false })),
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
vi.mock('electron-updater', () => ({ autoUpdater: spies.autoUpdater }));
vi.mock('./authCallback', () => ({
  createAuthCallback: () => ({ close: vi.fn() }),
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
vi.mock('./ipc', () => ({
  handle: spies.ipc,
  handleSync: vi.fn(),
  registerDebugModeHandler: vi.fn(),
}));
vi.mock('./mainWindow', () => ({
  configureMainWindow: spies.configure,
  showMainWindow: spies.show,
  getMainWindow: () => undefined,
  isQuitting: () => false,
}));
vi.mock('./profiles', (importOriginal) => importOriginal());
vi.mock('./profileIcons', () => ({
  createProfileIcons: () => ({ get: () => ({}), refresh: () => false }),
}));

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  spies.autoUpdater.autoInstallOnAppQuit = false;
  spies.readyVersion.mockReset();
  vi.clearAllMocks();
  vi.resetModules();
});

function fixture(primary: boolean, switches: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-profile-isolation-'));
  const registry = createProfileRegistry(root);
  const paths = { userData: root, sessionData: root };
  const profileDir = primary ? root : registry.profileDir('work');
  const lock = vi.fn(() => {
    expect(paths).toEqual({ userData: profileDir, sessionData: profileDir });
    return true;
  });
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    setDesktopName: vi.fn(),
    setBadgeCount: vi.fn(),
    getAppPath: () => root,
    setPath: (name: keyof typeof paths, value: string) => {
      paths[name] = value;
    },
    getPath: (name: keyof typeof paths) => paths[name],
    requestSingleInstanceLock: lock,
    whenReady: async () => undefined,
    isReady: () => true,
    exit: vi.fn(),
    quit: vi.fn(),
    focus: vi.fn(),
    commandLine: {
      hasSwitch: () => false,
      getSwitchValue: (name: string) => switches[name] ?? '',
      appendSwitch: vi.fn(),
    },
  });
  const showMessageBox = vi.fn(async () => undefined);
  const buildFromTemplate = vi.fn();
  const sendActionToFirstResponder = vi.fn();
  vi.stubEnv('MINDROOM_DESKTOP_TEST', '1');
  vi.stubEnv('MINDROOM_DESKTOP_USER_DATA', root);
  process.argv = primary ? argv : [...argv, '--profile=work'];
  vi.doMock('electron', () => ({
    app,
    dialog: { showMessageBox },
    autoUpdater: { on: spies.nativeUpdateEvent },
    powerMonitor: { on: spies.power },
    globalShortcut: { register: spies.shortcut, unregisterAll: vi.fn() },
    Menu: { buildFromTemplate, sendActionToFirstResponder, setApplicationMenu: vi.fn() },
    webContents: { getFocusedWebContents: () => null },
    session: { defaultSession: { enableNetworkEmulation: vi.fn() } },
  }));
  const close = () => {
    try {
      spies.available.mockReturnValueOnce(false);
      app.emit('will-quit', { preventDefault: vi.fn() });
    } finally {
      spies.available.mockReset().mockReturnValue(true);
      vi.doUnmock('electron');
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  return {
    registry,
    profileDir,
    app,
    lock,
    showMessageBox,
    buildFromTemplate,
    sendActionToFirstResponder,
    close,
  };
}

const scrollFeature = 'VSyncAlignedPresentationForScrolling';
it.each([
  ['darwin', '', '', scrollFeature],
  ['darwin', 'OtherEnabled', 'OtherDisabled', `OtherDisabled,${scrollFeature}`],
  ['darwin', `OtherEnabled,${scrollFeature}`, 'OtherDisabled', undefined],
  ['darwin', 'OtherEnabled', `OtherDisabled,${scrollFeature}`, undefined],
  ['linux', 'OtherEnabled', 'OtherDisabled', undefined],
  ['win32', 'OtherEnabled', 'OtherDisabled', undefined],
] as const)(
  'configures startup features on %s (enabled=%s, disabled=%s)',
  async (platform, enabled, disabled, added) => {
    const { app, lock, close } = fixture(true, {
      'enable-features': enabled,
      'disable-features': disabled,
    });
    lock.mockReturnValue(false); // Exercise only startup before app readiness.
    const original = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: platform });
      await import('./index');
      expect(app.commandLine.appendSwitch.mock.calls).toEqual([
        ['enable-features', [enabled, 'SplitCacheByNetworkIsolationKey'].filter(Boolean).join(',')],
        ...(added ? [['disable-features', added]] : []),
      ]);
    } finally {
      Object.defineProperty(process, 'platform', { value: original });
      close();
    }
  }
);

it.runIf(process.platform === 'darwin')(
  'uses the native responder for Edit menu paste when no webContents has focus',
  async () => {
    const { buildFromTemplate, sendActionToFirstResponder, close } = fixture(true);
    try {
      await import('./index');
      const menu = buildFromTemplate.mock.lastCall?.[0] as Electron.MenuItemConstructorOptions[];
      const edit = menu.find((item) => item.label === 'Edit')
        ?.submenu as Electron.MenuItemConstructorOptions[];
      const paste = edit.find((item) => item.label === 'Paste and Match Style');
      paste?.click?.({} as Electron.MenuItem, undefined, {});
      expect(sendActionToFirstResponder).toHaveBeenCalledExactlyOnceWith('pasteAndMatchStyle:');
    } finally {
      close();
    }
  }
);

it.each([false, true])('isolates paths and machine-wide services (primary=%s)', async (primary) => {
  const { registry, app, lock, close } = fixture(primary);
  const marker = registry.runningFile(primary ? 'default' : 'work');
  try {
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
    await import('./index');
    expect(lock).toHaveBeenCalledOnce();
    expect(app.exit).not.toHaveBeenCalled();
    expect(fs.existsSync(marker)).toBe(true);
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
    if (!primary) {
      app.emit('will-quit', { preventDefault: vi.fn() });
      app.emit('quit', {}, 0);
      expect(fs.existsSync(marker)).toBe(true);
    }
    expect(spies.ipc.mock.calls.map(([channel]) => channel)).toEqual(
      expect.arrayContaining(['desktop:set-badge', 'desktop:profiles-list'])
    );
  } finally {
    close();
  }
});

it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
  'opens Default and reports it running when the profile owners directory is read-only',
  async () => {
    const { registry, app, lock, close } = fixture(true);
    const marker = registry.runningFile('default');
    const owners = path.dirname(marker);
    fs.mkdirSync(owners, { mode: 0o500 });
    try {
      await import('./index');

      expect(lock).toHaveBeenCalledOnce();
      expect(app.exit).not.toHaveBeenCalled();
      expect(spies.show).toHaveBeenCalledOnce();
      expect(fs.existsSync(marker)).toBe(false);
      const list = spies.ipc.mock.calls.find(([channel]) => channel === 'desktop:profiles-list')!;
      await expect(list[3]()).resolves.toMatchObject({
        ok: true,
        value: { profiles: [{ id: 'default', running: true }] },
      });
    } finally {
      fs.chmodSync(owners, 0o700);
      close();
    }
  }
);

it.each(['malformed JSON', '{"version":2}', null])(
  'starts the primary without profile management when the registry is unusable (%s)',
  async (contents) => {
    const { registry, app, lock, showMessageBox, buildFromTemplate, close } = fixture(true);
    try {
      fs.mkdirSync(registry.dir);
      if (contents === null) fs.mkdirSync(registry.file);
      else fs.writeFileSync(registry.file, contents);
      vi.stubEnv('MINDROOM_DESKTOP_AUTO_LAUNCH_PROFILES', '1');
      await import('./index');

      expect(lock).toHaveBeenCalledOnce();
      expect(app.exit).not.toHaveBeenCalled();
      expect(spies.show).toHaveBeenCalledOnce();
      expect(spies.configure).toHaveBeenCalledWith(expect.objectContaining({ profile: undefined }));
      expect(JSON.stringify(buildFromTemplate.mock.calls)).not.toContain('Manage Profiles');
      expect(
        spies.ipc.mock.calls.some(([channel]) => channel.startsWith('desktop:profiles-'))
      ).toBe(false);
      expect(showMessageBox).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ type: 'warning', detail: expect.stringContaining(registry.file) })
      );
      expect(fs.readdirSync(registry.dir)).toEqual(['profiles.json']);
      if (contents === null) expect(fs.statSync(registry.file).isDirectory()).toBe(true);
      else expect(fs.readFileSync(registry.file, 'utf8')).toBe(contents);

      app.emit('second-instance', {}, []);
      expect(app.focus).toHaveBeenCalledOnce();
      app.emit('activate');
      expect(spies.show).toHaveBeenCalledTimes(3);
    } finally {
      close();
    }
  }
);

it('refuses a secondary when its registration cannot be verified', async () => {
  const { registry, app, lock, profileDir, close } = fixture(false);
  try {
    fs.mkdirSync(registry.dir);
    fs.writeFileSync(registry.file, 'malformed JSON');
    await import('./index');

    expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(lock).not.toHaveBeenCalled();
    expect(spies.show).not.toHaveBeenCalled();
    expect(fs.existsSync(profileDir)).toBe(false);
  } finally {
    close();
  }
});

it.runIf(process.platform === 'linux').each([false, true])(
  'only lets the AppImage install on quit when no secondary is live (running=%s)',
  async (running) => {
    const { app, registry, close } = fixture(true);
    try {
      if (running) {
        const dir = registry.profileDir('work');
        fs.mkdirSync(dir, { recursive: true });
        registry.markRunning('work');
        fs.renameSync(registry.dir, `${registry.dir}-before-restore`);
        fs.mkdirSync(dir, { recursive: true });
      }
      await import('./index');
      spies.autoUpdater.autoInstallOnAppQuit = true;
      // electron-updater registers this after the download finishes.
      const installOnQuit = vi.fn(() => spies.autoUpdater.autoInstallOnAppQuit);
      app.on('quit', installOnQuit);
      app.emit('quit', {}, 0);
      expect(installOnQuit).toHaveReturnedWith(!running);
    } finally {
      close();
    }
  }
);

it('blocks an explicit update with an unlisted secondary without waiting for the warning', async () => {
  const { registry, showMessageBox, close } = fixture(true);
  let dismissWarning!: () => void;
  showMessageBox.mockReturnValueOnce(
    new Promise<undefined>((resolve) => {
      dismissWarning = () => resolve(undefined);
    })
  );
  try {
    registry.markRunning('work');
    spies.readyVersion.mockReturnValue('2026.12.12');
    await import('./index');
    const install = spies.ipc.mock.calls.find(
      ([channel]) => channel === 'desktop:update-install'
    )?.[3];
    expect(install).toBeDefined();
    await expect(Promise.race([install!(), setImmediate('warning still open')])).resolves.toEqual({
      ok: false,
      code: 'PROFILES_OPEN',
    });
    expect(spies.install).not.toHaveBeenCalled();
    expect(showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Close the other MindRoom profiles, then restart to install the update.',
      })
    );

    dismissWarning();
    fs.writeFileSync(
      registry.runningFile('work'),
      JSON.stringify({ pid: 2_147_483_647, startId: 'old' })
    );
    await expect(install!()).resolves.toEqual({ ok: true, value: undefined });
    expect(spies.install).toHaveBeenCalledOnce();
  } finally {
    dismissWarning();
    close();
  }
});

it('reports NOT_READY when update readiness changes during secondary shutdown', async () => {
  const { showMessageBox, close } = fixture(true);
  try {
    let finishShutdown!: (closed: boolean) => void;
    const shutdown = new Promise<boolean>((resolve) => {
      finishShutdown = resolve;
    });
    const closeSecondaries = vi.fn(() => shutdown);
    const { createPrimaryServices } = await import('./primaryServices');
    const services = createPrimaryServices({
      isTest: false,
      systemVersion: '',
      mainOwners: () => [],
      openUrl: async () => undefined,
      focusMainWindow: vi.fn(),
      openDesktopAccessSettings: vi.fn(),
      prepareForQuit: vi.fn(),
      closeSecondaries,
      hasRunningSecondaries: () => true,
      onUpdateStatusChange: vi.fn(),
    });
    try {
      spies.readyVersion.mockReturnValue('2026.12.12');
      const install = spies.ipc.mock.calls.find(
        ([channel]) => channel === 'desktop:update-install'
      )![3];
      const result = install();
      expect(closeSecondaries).toHaveBeenCalledOnce();
      spies.readyVersion.mockReturnValue(undefined);
      finishShutdown(true);
      await expect(result).resolves.toEqual({ ok: false, code: 'NOT_READY' });
      expect(spies.install).not.toHaveBeenCalled();
      expect(showMessageBox).not.toHaveBeenCalled();
    } finally {
      services.close();
    }
  } finally {
    close();
  }
});
