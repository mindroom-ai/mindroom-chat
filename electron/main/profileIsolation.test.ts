import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { MEETING_CAPTURE_PENDING_EVENT } from '../../src/app/lib/meetingCaptureTypes';
import { MeetingCaptureManager, type createMeetingCapture } from './meetingCapture';
import { createProfileRegistry, processStartId } from './profiles';

const spies = vi.hoisted(() => ({
  available: vi.fn(() => true),
  access: vi.fn(() => ({ isAvailable: () => spies.available(), start: vi.fn() })),
  accessHandlers: vi.fn(),
  quickCapture: vi.fn(() => ({ toggle: vi.fn(), flushState: vi.fn() })),
  helper: vi.fn(),
  updater: vi.fn((..._args: Parameters<typeof import('./updater').startUpdater>) => ({
    readyVersion: spies.readyVersion,
    check: vi.fn(),
    install: spies.install,
    cancelInstallAttempt: vi.fn(),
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
  isShellApprovalUrl: () => false,
  serveBundle: vi.fn(),
}));
vi.mock('./security', () => ({
  shouldRefuseUnsandboxedAppImage: () => false,
  supportsQuickCaptureScreenshots: () => true,
  supportsSystemScreenShare: () => true,
  stripMediaRedirectAuth: vi.fn(),
  guardSession: vi.fn(),
  guardWebContents: vi.fn(),
  registerExternalOpenHandler: vi.fn(),
  setBlockedUrlRecorder: vi.fn(),
}));
vi.mock('./trackpadSwipe', () => ({
  setTrackpadSwipeRecorder: vi.fn(),
  attachTrackpadSwipe: vi.fn(),
}));
vi.mock('./ipc', () => ({
  handle: spies.ipc,
  isAuthorized: () => true,
  handleSync: vi.fn(),
  registerDebugModeHandler: vi.fn(),
}));
vi.mock('./profiles', (importOriginal) => importOriginal());
vi.mock('./updateHud', () => ({ launchUpdateHud: vi.fn() }));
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

function fixture(
  primary: boolean,
  {
    realMainWindow = false,
    switches = {},
  }: { realMainWindow?: boolean; switches?: Record<string, string> } = {}
) {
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
    getVersion: () => '0.1.0',
    setPath: (name: keyof typeof paths, value: string) => {
      paths[name] = value;
    },
    getPath: (name: keyof typeof paths) => paths[name],
    requestSingleInstanceLock: lock,
    whenReady: vi.fn(async (): Promise<void> => undefined),
    isReady: () => true,
    exit: vi.fn(),
    quit: vi.fn(),
    relaunch: vi.fn(),
    focus: vi.fn(),
    commandLine: {
      hasSwitch: (name: string) => realMainWindow && name === 'headless',
      getSwitchValue: (name: string) => switches[name] ?? '',
      appendSwitch: vi.fn(),
    },
  });
  const showMessageBox = vi.fn(
    async (): Promise<Electron.MessageBoxReturnValue | undefined> => undefined
  );
  const showErrorBox = vi.fn<(title: string, content: string) => void>();
  const buildFromTemplate = vi.fn();
  const sendActionToFirstResponder = vi.fn();
  const page = new EventTarget();
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    executeJavaScript: vi.fn(async () => {
      throw new Error('Storage page failed');
    }),
    mainFrame: {
      origin: 'capacitor://localhost',
      url: 'capacitor://localhost/',
      send: vi.fn(),
      executeJavaScript: vi.fn(
        async (source: string): Promise<unknown> =>
          runInNewContext(source, { dispatchEvent: page.dispatchEvent.bind(page), Event }) === true
      ),
    },
  });
  class BrowserWindow extends EventEmitter {
    webContents = contents;
    isDestroyed = () => false;
    isFullScreen = () => false;
    isVisible = () => false;
    isMinimized = () => false;
    getBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
    setTitle = vi.fn();
    loadURL = vi.fn(async () => undefined);
  }
  if (realMainWindow) vi.doUnmock('./mainWindow');
  else {
    vi.doMock('./mainWindow', () => ({
      configureMainWindow: spies.configure,
      showMainWindow: spies.show,
      getMainWindow: () => undefined,
      isQuitting: () => false,
    }));
  }
  vi.stubEnv('MINDROOM_DESKTOP_TEST', realMainWindow ? '0' : '1');
  vi.stubEnv('MINDROOM_DESKTOP_USER_DATA', root);
  process.argv = primary ? argv : [...argv, '--profile=work'];
  vi.doMock('electron', () => ({
    app,
    BrowserWindow,
    screen: { getAllDisplays: () => [], getDisplayMatching: () => ({ id: 1 }) },
    dialog: { showMessageBox, showErrorBox },
    autoUpdater: { on: spies.nativeUpdateEvent },
    powerMonitor: { on: spies.power },
    globalShortcut: { register: spies.shortcut, unregisterAll: vi.fn() },
    Menu: { buildFromTemplate, sendActionToFirstResponder, setApplicationMenu: vi.fn() },
    webContents: { getFocusedWebContents: () => null },
    session: { defaultSession: { enableNetworkEmulation: vi.fn() } },
  }));
  const close = () => {
    try {
      spies.available.mockReturnValue(false);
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
    showErrorBox,
    buildFromTemplate,
    sendActionToFirstResponder,
    contents,
    page,
    close,
  };
}

function fakeMeetingCapture() {
  const helper = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(() => true),
  });
  const commands: string[] = [];
  helper.stdin.setEncoding('utf8').on('data', (command: string) => commands.push(command));
  const spawn = vi.fn(() => helper);
  const create: typeof createMeetingCapture = (_directory, _version, io) =>
    new MeetingCaptureManager(undefined, { ...io, spawn });
  const createCapture = vi.fn(create);
  vi.doMock('./meetingCapture', () => ({ createMeetingCapture: createCapture }));
  const write = (type: string, fields: object) =>
    helper.stdout.write(`${JSON.stringify({ type, ...fields })}\n`);
  const offerId = '10000000-0000-4000-8000-000000000001';
  const destination = { id: '!meeting:example.test', label: 'Test room' };
  const configure = () => {
    const created = createCapture.mock.results[0];
    if (created?.type !== 'return') throw new Error('Meeting manager was not created');
    const capture = created.value;
    capture.configure({
      offerId,
      enabled: true,
      destinations: [destination],
      defaultDestinationId: null,
    });
    return capture;
  };
  const start = (sessionId: string) =>
    write('session-started', {
      offerId,
      manual: false,
      sessionId,
      destinationId: destination.id,
      appName: 'Example meeting',
      bundleId: 'example.test.meeting',
      pid: 123,
      startedAtMs: 1000,
    });
  const stop = (sessionId: string) => write('session-ended', { sessionId, reason: 'user-stop' });
  return { helper, commands, spawn, configure, write, start, stop };
}

it.each([false, true])(
  'warns before quitting with capture paused=%s and keeps it alive on a veto',
  async (paused) => {
    const { app, contents, page, showMessageBox, close } = fixture(true, { realMainWindow: true });
    const { helper, commands, spawn, configure, write, start, stop } = fakeMeetingCapture();
    try {
      await import('./index');
      const { isQuitting } = await import('./mainWindow');
      // A busy renderer with no prior meeting is irrelevant, even when the helper is supported.
      const execute = contents.mainFrame.executeJavaScript.getMockImplementation()!;
      contents.mainFrame.executeJavaScript.mockReturnValue(new Promise(() => undefined));
      const idleQuit = { preventDefault: vi.fn() };
      app.emit('before-quit', idleQuit);
      expect(idleQuit.preventDefault).not.toHaveBeenCalled();
      expect(contents.mainFrame.executeJavaScript).not.toHaveBeenCalled();
      contents.mainFrame.executeJavaScript.mockImplementation(execute);
      contents.emit('will-prevent-unload');
      const capture = configure();
      start('fake-session');
      if (paused) write('session-paused', { sessionId: 'fake-session', paused: true });
      const active = capture.status();
      expect(active.activeSession?.paused).toBe(paused);
      expect(active.watcherEnabled).toBe(true);
      expect(active.activeSession?.sessionId).toBe('fake-session');
      const release = spies.ipc.mock.calls.find(
        ([channel]) => channel === 'desktop:meeting:release'
      )![3] as (mode: 'if-idle', owner: unknown) => Promise<unknown>;
      await expect(release('if-idle', contents)).resolves.toEqual({ ok: true, value: false });

      const ask = (response: number) =>
        showMessageBox.mockResolvedValueOnce({ response, checkboxChecked: false });
      const beforeQuit = () => {
        const event = { preventDefault: vi.fn() };
        app.emit('before-quit', event);
        return event;
      };
      if (!paused) {
        spies.readyVersion.mockReturnValue('2026.12.12');
        const install = spies.ipc.mock.calls.find(
          ([channel]) => channel === 'desktop:update-install'
        )![3];
        const blocked = {
          ok: false,
          code: 'MEETING_IN_PROGRESS',
          message: 'Finish meeting transcription, then try again.',
        };
        await expect(install()).resolves.toEqual(blocked);
        expect(spies.install).not.toHaveBeenCalled();
        expect(isQuitting()).toBe(false);
        expect(showMessageBox).toHaveBeenCalledExactlyOnceWith({
          type: 'warning',
          message: blocked.message,
        });
        showMessageBox.mockClear();
      }

      let dismissWarning!: (response: Electron.MessageBoxReturnValue) => void;
      showMessageBox.mockReturnValueOnce(
        new Promise((resolve) => {
          dismissWarning = resolve;
        })
      );
      expect(beforeQuit().preventDefault).toHaveBeenCalledOnce();
      expect(beforeQuit().preventDefault).toHaveBeenCalledOnce();
      expect(showMessageBox).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          buttons: ['Cancel', 'Quit Anyway'],
          defaultId: 0,
          cancelId: 0,
        })
      );
      expect(isQuitting()).toBe(false);
      expect(capture.status()).toEqual(active);
      contents.mainFrame.send.mockClear();
      write('status', {
        supported: true,
        permissions: { microphone: 'granted', systemAudio: 'granted' },
      });
      expect(contents.mainFrame.send).toHaveBeenCalledOnce();
      dismissWarning({ response: 0, checkboxChecked: false });
      await setImmediate();
      expect(app.quit).not.toHaveBeenCalled();
      expect(capture.status().activeSession).toEqual(active.activeSession);

      const confirmedQuit = async () => {
        ask(1);
        expect(beforeQuit().preventDefault).toHaveBeenCalledOnce();
        const prompts = showMessageBox.mock.calls.length;
        await setImmediate();
        expect(isQuitting()).toBe(true);
        expect(beforeQuit().preventDefault).not.toHaveBeenCalled();
        expect(showMessageBox).toHaveBeenCalledTimes(prompts);
      };
      await confirmedQuit();
      expect(app.quit).toHaveBeenCalledOnce();
      contents.emit('will-prevent-unload', { preventDefault: vi.fn() });
      expect(isQuitting()).toBe(false);
      expect(capture.status()).toMatchObject({
        watcherEnabled: true,
        activeSession: active.activeSession,
      });
      expect(spawn).toHaveBeenCalledOnce();
      expect(helper.stdin.writableEnded).toBe(false);

      // The native session ends immediately, but the renderer still owns transport work.
      const draining = (event: Event) => event.preventDefault();
      page.addEventListener(MEETING_CAPTURE_PENDING_EVENT, draining);
      stop('fake-session');
      expect(capture.status().activeSession).toBeNull();
      await expect(release('if-idle', contents)).resolves.toEqual({ ok: true, value: false });
      ask(0);
      expect(beforeQuit().preventDefault).toHaveBeenCalledOnce();
      await setImmediate();
      expect(showMessageBox).toHaveBeenCalledTimes(3);
      expect(app.quit).toHaveBeenCalledOnce();
      expect(isQuitting()).toBe(false);
      expect(helper.stdin.writableEnded).toBe(false);
      if (!paused) {
        const install = spies.ipc.mock.calls.find(
          ([channel]) => channel === 'desktop:update-install'
        )![3];
        await expect(install()).resolves.toMatchObject({ ok: false, code: 'MEETING_IN_PROGRESS' });
        expect(spies.install).not.toHaveBeenCalled();
        expect(showMessageBox).toHaveBeenCalledTimes(4);
        showMessageBox.mockClear();
      }

      page.removeEventListener(MEETING_CAPTURE_PENDING_EVENT, draining);
      const frame = contents.mainFrame;
      let finishProbe!: (allowed: boolean) => void;
      frame.executeJavaScript.mockReturnValueOnce(
        new Promise((resolve) => {
          finishProbe = resolve;
        })
      );
      const releaseOldFrame = release('if-idle', contents);
      contents.mainFrame = { ...frame };
      finishProbe(true);
      await expect(releaseOldFrame).resolves.toEqual({ ok: true, value: false });
      expect(helper.stdin.writableEnded).toBe(false);

      expect(beforeQuit().preventDefault).toHaveBeenCalledOnce();
      await setImmediate();
      expect(app.quit).toHaveBeenCalledTimes(2);
      expect(showMessageBox).toHaveBeenCalledTimes(paused ? 3 : 0);
      expect(beforeQuit().preventDefault).not.toHaveBeenCalled();
      // A successful retry reaches will-quit, past the renderer's veto point.
      spies.available.mockReturnValueOnce(false);
      app.emit('will-quit', { preventDefault: vi.fn() });
      expect(capture.status()).toMatchObject({ watcherEnabled: false, activeSession: null });
      expect(commands.filter((line) => line === '{"type":"quit"}\n')).toHaveLength(1);
    } finally {
      close();
      helper.emit('close');
      vi.doUnmock('./meetingCapture');
    }
  }
);

it.each(['dead', 'exits', 'live copy', 'live LevelDB', 'live SQLite', 'unreadable'])(
  'checks the previous primary before touching storage: %s',
  async (state) => {
    const { app, registry, profileDir, showErrorBox, close } = fixture(true);
    const backup = path.join(profileDir, 'indexeddb-safety-copy');
    const sqlite = path.join(profileDir, 'IndexedDB', 'capacitor_localhost_0');
    const marker = registry.runningFile('default');
    const old =
      state === 'unreadable'
        ? 'bad JSON'
        : JSON.stringify({ pid: process.ppid, startId: processStartId(process.ppid) });
    const gone = JSON.stringify({ pid: 2_147_483_647, startId: 'old' });
    const sqliteOnly = state === 'dead' || state === 'live SQLite';
    const hasCopy = !sqliteOnly && state !== 'live LevelDB';
    const blocked = state.startsWith('live');
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const wait = vi.spyOn(Atomics, 'wait').mockImplementation(() => {
      expect(fs.readFileSync(marker, 'utf8')).toBe(old);
      expect(fs.existsSync(backup)).toBe(hasCopy);
      now += state === 'exits' ? 200 : 15_000;
      if (state === 'exits') fs.writeFileSync(marker, gone);
      return 'timed-out';
    });
    try {
      vi.stubEnv('DISPLAY', ':0');
      vi.stubEnv('MINDROOM_DESKTOP_TEST', '0');
      registry.markRunning('default');
      fs.writeFileSync(marker, state === 'dead' ? gone : old);
      if (hasCopy) fs.mkdirSync(backup);
      if (sqliteOnly) fs.mkdirSync(sqlite, { recursive: true });
      else if (!hasCopy || state === 'unreadable') {
        fs.mkdirSync(`${sqlite}.indexeddb.leveldb`, { recursive: true });
        fs.writeFileSync(path.join(profileDir, 'indexeddb-move-version'), app.getVersion());
      }
      await import('./index');
      await setImmediate();
      expect(wait).toHaveBeenCalledTimes(state === 'dead' ? 0 : 1);
      expect(fs.existsSync(backup)).toBe(blocked && hasCopy);
      expect(spies.show).toHaveBeenCalledTimes(blocked ? 0 : 1);
      if (blocked) {
        expect(showErrorBox).toHaveBeenCalledWith(
          'MindRoom',
          expect.stringContaining('still closing')
        );
        expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
        expect(fs.readFileSync(marker, 'utf8')).toBe(old);
      } else {
        expect(registry.runningProfilePid('default')).toBe(process.pid);
        if (state === 'unreadable') {
          wait.mockClear();
          vi.resetModules();
          await import('./index');
          await setImmediate();
          expect(wait).not.toHaveBeenCalled();
          expect(spies.show).toHaveBeenCalledTimes(2);
        }
      }
    } finally {
      clock.mockRestore();
      wait.mockRestore();
      close();
    }
  }
);

it.each([false, true])(
  'does not apply a quit approval to a later session (already draining: %s)',
  async (draining) => {
    const { app, page, showMessageBox, close } = fixture(true, { realMainWindow: true });
    const { helper, configure, start, stop } = fakeMeetingCapture();
    try {
      await import('./index');
      const capture = configure();
      start('first');
      expect(capture.status().activeSession?.sessionId).toBe('first');

      let approve!: (value: Electron.MessageBoxReturnValue) => void;
      showMessageBox.mockReturnValueOnce(
        new Promise((resolve) => {
          approve = resolve;
        })
      );
      const event = { preventDefault: vi.fn() };
      app.emit('before-quit', event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(showMessageBox).toHaveBeenCalledOnce();
      stop('first');
      start('second');
      expect(capture.status().activeSession?.sessionId).toBe('second');
      if (draining) {
        stop('second');
        page.addEventListener(MEETING_CAPTURE_PENDING_EVENT, (pending) => pending.preventDefault());
      }
      approve({ response: 1, checkboxChecked: false });
      await setImmediate();
      expect(app.quit).not.toHaveBeenCalled();
      expect(helper.stdin.writableEnded).toBe(false);
    } finally {
      close();
      helper.emit('close');
      vi.doUnmock('./meetingCapture');
    }
  }
);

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
      switches: { 'enable-features': enabled, 'disable-features': disabled },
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

it.each(['dialog', 'test', 'no display'])(
  'blocks startup with a pending safety copy (%s)',
  async (mode) => {
    const { app, profileDir, showErrorBox, close } = fixture(true, {
      switches: { 'disable-features': 'IdbSqliteOnDiskRollout' },
    });
    const backup = path.join(profileDir, 'indexeddb-safety-copy');
    fs.mkdirSync(backup);
    const original = process.platform;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let ready!: () => void;
    app.whenReady.mockReturnValue(
      new Promise<void>((resolve) => {
        ready = resolve;
      })
    );
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      vi.stubEnv('MINDROOM_DESKTOP_TEST', mode === 'test' ? '1' : '0');
      vi.stubEnv('DISPLAY', mode === 'no display' ? undefined : ':0');
      vi.stubEnv('WAYLAND_DISPLAY', undefined);
      await import('./index');
      expect(showErrorBox).not.toHaveBeenCalled();
      if (mode === 'dialog') expect(app.exit).not.toHaveBeenCalled();
      else expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
      ready();
      await setImmediate();
      if (mode === 'dialog') {
        expect(showErrorBox).toHaveBeenCalledExactlyOnceWith(
          'MindRoom',
          expect.stringContaining(backup)
        );
        expect(showErrorBox.mock.calls[0]?.[1]).toContain(
          'Restart without the IndexedDB feature override.'
        );
        expect(showErrorBox).toHaveBeenCalledBefore(app.exit);
      } else expect(showErrorBox).not.toHaveBeenCalled();
      expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(spies.show).not.toHaveBeenCalled();
      expect(fs.existsSync(backup)).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', { value: original });
      warn.mockRestore();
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
  'opens Default after restoring storage, without starting a move, if the owner cannot be written',
  async () => {
    const { registry, app, lock, profileDir, close } = fixture(true);
    const marker = registry.runningFile('default');
    const owners = path.dirname(marker);
    const backup = path.join(profileDir, 'indexeddb-safety-copy');
    const saved = path.join(backup, 'capacitor_localhost_0.indexeddb.leveldb');
    const statfs = vi.spyOn(fs, 'statfsSync');
    fs.mkdirSync(owners, { mode: 0o500 });
    try {
      fs.mkdirSync(saved, { recursive: true });
      fs.writeFileSync(path.join(saved, 'data'), 'saved');
      await import('./index');

      expect(lock).toHaveBeenCalledOnce();
      expect(app.exit).not.toHaveBeenCalled();
      expect(spies.show).toHaveBeenCalledOnce();
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(backup)).toBe(false);
      expect(
        fs.readFileSync(path.join(profileDir, 'IndexedDB', path.basename(saved), 'data'), 'utf8')
      ).toBe('saved');
      expect(statfs).not.toHaveBeenCalled();
      const list = spies.ipc.mock.calls.find(([channel]) => channel === 'desktop:profiles-list')!;
      await expect(list[3]()).resolves.toMatchObject({
        ok: true,
        value: { profiles: [{ id: 'default', running: true }] },
      });
    } finally {
      statfs.mockRestore();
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
      fs.writeFileSync(path.join(registry.dir, '.reopen-after-update.json'), '["work"]');
      vi.stubEnv('MINDROOM_DESKTOP_AUTO_LAUNCH_PROFILES', '1');
      await import('./index');

      expect(lock).toHaveBeenCalledOnce();
      expect(app.exit).not.toHaveBeenCalled();
      expect(spies.show).toHaveBeenCalledOnce();
      expect(spies.configure).toHaveBeenCalledWith(expect.objectContaining({ profile: undefined }));
      expect(JSON.stringify(buildFromTemplate.mock.calls)).not.toContain('Manage Accounts…');
      expect(
        spies.ipc.mock.calls.some(([channel]) => channel.startsWith('desktop:profiles-'))
      ).toBe(false);
      expect(showMessageBox).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ type: 'warning', detail: expect.stringContaining(registry.file) })
      );
      expect(fs.readFileSync(path.join(registry.dir, '.reopen-after-update.json'), 'utf8')).toBe(
        '["work"]'
      );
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
        message: 'Close the separate MindRoom apps, then restart to install the update.',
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

function registerWork(registry: ReturnType<typeof createProfileRegistry>) {
  const work = {
    id: 'work',
    name: 'Work',
    icon: { kind: 'preset', preset: 'teal' },
    openOnLaunch: false,
  } as const;
  registry.locked(() => {
    const latest = registry.read();
    registry.write({ ...latest, profiles: [...latest.profiles, work] });
  });
  const stopWork = () =>
    fs.writeFileSync(
      registry.runningFile(work.id),
      JSON.stringify({ pid: 2_147_483_647, startId: 'old' })
    );
  return { stopWork, pending: path.join(registry.dir, '.reopen-after-update.json') };
}

it('preserves the update restart record when the storage move fails', async () => {
  const { app, close, profileDir, registry } = fixture(true);
  const { pending } = registerWork(registry);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const move = { leveldb: '', sqlite: '', backup: path.join(profileDir, 'indexeddb-safety-copy') };
  vi.doMock('./desktopStorage', async (original) => ({
    ...(await original<typeof import('./desktopStorage')>()),
    prepareDesktopStorage: () => move,
  }));
  try {
    fs.mkdirSync(move.backup);
    fs.writeFileSync(pending, '["work"]');
    await import('./index');
    await setImmediate();
    expect(app.relaunch).toHaveBeenCalledOnce();
    expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(spies.show).not.toHaveBeenCalled();
    expect(fs.existsSync(move.backup)).toBe(true);
    expect(fs.readFileSync(pending, 'utf8')).toBe('["work"]');
  } finally {
    vi.doUnmock('./desktopStorage');
    warn.mockRestore();
    close();
  }
});

it.each([true, false])(
  'only the primary lock holder consumes a restart record (locked=%s)',
  async (locked) => {
    const { registry, lock, close } = fixture(true);
    const launch = vi
      .spyOn(await import('./profiles'), 'spawnProfile')
      .mockResolvedValue(undefined);
    try {
      vi.stubEnv('MINDROOM_DESKTOP_AUTO_LAUNCH_PROFILES', '1');
      vi.stubEnv('MINDROOM_DESKTOP_LAUNCH_PROFILES', '1');
      if (!locked) lock.mockReturnValueOnce(false);
      const { pending } = registerWork(registry);
      fs.writeFileSync(pending, '["work","work"]');
      await import('./index');
      if (locked) {
        expect(launch).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'work', false);
        expect(fs.existsSync(pending)).toBe(false);
      } else {
        expect(launch).not.toHaveBeenCalled();
        expect(fs.readFileSync(pending, 'utf8')).toBe('["work","work"]');
      }
    } finally {
      launch.mockRestore();
      close();
    }
  }
);

async function runningWorkProfile() {
  const test = fixture(true, { realMainWindow: true });
  const { registry } = test;
  const { stopWork, pending } = registerWork(registry);
  registry.markRunning('work');
  spies.readyVersion.mockReturnValue('2026.12.12');
  const launch = vi.spyOn(await import('./profiles'), 'spawnProfile').mockResolvedValue(undefined);
  await import('./index');
  const install = spies.ipc.mock.calls.find(
    ([channel]) => channel === 'desktop:update-install'
  )![3];
  const hooks = spies.updater.mock.calls[0]![2]!;
  return { ...test, launch, pending, stopWork, install, hooks };
}

it.each(['none', 'late', 'early'] as const)('defers to ordinary quit (veto=%s)', async (veto) => {
  const { app, contents, close, launch, pending, stopWork, install, hooks } =
    await runningWorkProfile();
  try {
    const result = install();
    await setImmediate();
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'work', true);
    app.emit('before-quit', { preventDefault: vi.fn() });
    if (veto === 'none') {
      spies.available.mockReturnValueOnce(false);
      app.emit('will-quit', { preventDefault: vi.fn() });
    }
    // Exiting here would skip the asynchronous coordinator's cleanup.
    expect(fs.existsSync(pending)).toBe(false);
    stopWork();
    if (veto === 'early') {
      contents.emit('will-prevent-unload');
      expect(launch).toHaveBeenCalledTimes(1);
      spies.install.mockImplementationOnce(() => {
        expect(fs.existsSync(pending)).toBe(false);
        hooks.onBeforeInstall!();
        expect(fs.readFileSync(pending, 'utf8')).toBe('["work"]');
        hooks.onInstallFailed!();
      });
      await expect(result).resolves.toMatchObject({ ok: true });
      expect(spies.install).toHaveBeenCalledOnce();
    } else {
      await expect(result).resolves.toMatchObject({ code: 'NOT_READY' });
      expect(spies.install).not.toHaveBeenCalled();
      expect(launch).toHaveBeenCalledTimes(1);
      if (veto === 'late') contents.emit('will-prevent-unload');
    }
    expect(launch.mock.calls.map(([, id, quit]) => [id, quit])).toEqual(
      veto === 'none'
        ? [['work', true]]
        : [
            ['work', true],
            ['work', false],
          ]
    );
    expect(fs.existsSync(pending)).toBe(false);
  } finally {
    launch.mockRestore();
    close();
  }
});

it('restores profiles after installer failure even when the handoff write failed', async () => {
  const { close, launch, pending, stopWork, install, hooks } = await runningWorkProfile();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    fs.mkdirSync(pending);
    launch.mockImplementationOnce(async () => stopWork());
    spies.install.mockImplementationOnce(() => hooks.onBeforeInstall!());
    await expect(install()).resolves.toMatchObject({ ok: true });
    expect(spies.install).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not save'), expect.anything());
    hooks.onInstallFailed!();
    expect(launch.mock.calls.map(([, id, quit]) => [id, quit])).toEqual([
      ['work', true],
      ['work', false],
    ]);
  } finally {
    launch.mockRestore();
    warn.mockRestore();
    close();
  }
});

it('checks meeting work before shutdown and restores stopped profiles if a meeting or readiness changes', async () => {
  const { registry, showMessageBox, close } = fixture(true);
  const { stopWork, pending } = registerWork(registry);
  const launch = vi.fn(async (_id: string, quit: boolean) => {
    if (quit) stopWork();
  });
  const { createDesktopProfiles } = await import('./desktopProfiles');
  const profiles = createDesktopProfiles(registry, 'default', launch, vi.fn());
  const capturePending = vi.fn(async () => false).mockResolvedValueOnce(true);
  const { createPrimaryServices } = await import('./primaryServices');
  const services = createPrimaryServices({
    isTest: false,
    systemVersion: '',
    mainOwners: () => [],
    openUrl: async () => undefined,
    focusMainWindow: vi.fn(),
    openDesktopAccessSettings: vi.fn(),
    prepareForQuit: vi.fn(),
    capturePending,
    releaseIdleMeeting: vi.fn(async () => true),
    profiles,
    hasRunningSecondaries: () => true,
    onUpdateStatusChange: vi.fn(),
  });
  try {
    registry.markRunning('work');
    spies.readyVersion.mockReturnValue('2026.12.12');
    const install = spies.ipc.mock.calls.find(
      ([channel]) => channel === 'desktop:update-install'
    )![3];
    showMessageBox.mockReturnValueOnce(new Promise(() => undefined));
    await expect(
      Promise.race([install(), setImmediate('warning still open')])
    ).resolves.toMatchObject({
      ok: false,
      code: 'MEETING_IN_PROGRESS',
    });
    expect(launch).not.toHaveBeenCalled();
    expect(showMessageBox).toHaveBeenCalledOnce();

    capturePending.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(install()).resolves.toMatchObject({ ok: false, code: 'MEETING_IN_PROGRESS' });
    expect(launch.mock.calls).toEqual([
      ['work', true],
      ['work', false],
    ]);
    launch.mockClear();
    showMessageBox.mockClear();
    registry.markRunning('work');
    launch.mockImplementationOnce(async () => {
      stopWork();
      spies.readyVersion.mockReturnValue(undefined);
    });
    await expect(install()).resolves.toEqual({ ok: false, code: 'NOT_READY' });
    expect(launch.mock.calls).toEqual([
      ['work', true],
      ['work', false],
    ]);
    expect(fs.existsSync(pending)).toBe(false);
    expect(spies.install).not.toHaveBeenCalled();
    expect(showMessageBox).not.toHaveBeenCalled();
  } finally {
    services.close();
    profiles.close();
    close();
  }
});
