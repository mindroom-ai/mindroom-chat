import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  autoUpdater as nativeAutoUpdater,
  dialog,
  globalShortcut,
  powerMonitor,
  screen,
} from 'electron';
import { autoUpdater } from 'electron-updater';
import { APP_ORIGIN } from './bundleProtocol';
import {
  getCopilotCapture,
  getPickerPids,
  onCopilotCaptureChange,
  registerCopilotCapture,
} from './copilotCapture';
import {
  createDesktopAccess,
  registerDesktopAccessHandlers,
  type DesktopAccessHandle,
} from './desktopAccess';
import { resolveDesktopHelperBinary } from './desktopBridgeProcess';
import type { createDesktopProfiles } from './desktopProfiles';
import { createScreenshotHelper, resolveHelperPath, type ScreenshotTarget } from './helper';
import { handle, sendDesktopStatusEvent, type Result } from './ipc';
import { getMainWindow, isQuitting, setQuitting } from './mainWindow';
import { MEETING_SHUTDOWN_BLOCKED } from './meetingCaptureIpc';
import { resolveControlHudIconPath, resolveControlHudPath } from './nativeControlHud';
import { getOverlayPids, setCaptureHudWindows } from './nativeOverlayHud';
import { createQuickCapture } from './quickCapture';
import { supportsQuickCaptureScreenshots } from './security';
import { launchUpdateHud, type UpdateHudHandle } from './updateHud';
import { isUpdaterSupported, startUpdater } from './updater';

const SCREEN_RECORDING_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
const noArgs = (args: unknown[]) => (args.length === 0 ? true : undefined);
const liveOwners = (wc: Electron.WebContents | undefined): readonly Electron.WebContents[] =>
  wc && !wc.isDestroyed() ? [wc] : [];

type Options = {
  isTest: boolean;
  systemVersion: string;
  mainOwners: () => readonly Electron.WebContents[];
  openUrl: (url: string) => Promise<void>;
  focusMainWindow: () => void;
  openDesktopAccessSettings: () => void;
  prepareForQuit: () => void;
  capturePending: () => Promise<boolean>;
  releaseIdleMeeting: () => Promise<boolean>;
  profiles?: Pick<
    ReturnType<typeof createDesktopProfiles>,
    'closeSecondaries' | 'saveReopenAfterUpdate' | 'reopenSecondaries'
  >;
  hasRunningSecondaries: () => boolean;
  onUpdateStatusChange: () => void;
};

function createAccess({
  isTest,
  focusMainWindow,
  openDesktopAccessSettings,
  prepareForQuit,
  capturePending,
  releaseIdleMeeting,
  mainOwners,
}: Options) {
  const unpackaged = !app.isPackaged;
  const desktopUserDataDir = app.getPath('userData');
  const desktopHelperOverride = unpackaged ? process.env.MINDROOM_DESKTOP_HELPER_BIN : undefined;
  const desktopHelperResolution = resolveDesktopHelperBinary({
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    unpackagedRoot: path.resolve(__dirname, '../..'),
    envOverride: desktopHelperOverride,
  });
  const testBridgeDir =
    isTest || desktopHelperOverride
      ? path.join(desktopUserDataDir, 'desktop-bridge-test')
      : undefined;
  const controlHudPaths = {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    unpackagedDir: __dirname,
  };
  const desktopAccess = createDesktopAccess({
    platform: process.platform,
    arch: process.arch,
    userDataDir: desktopUserDataDir,
    configPath:
      unpackaged && process.env.MINDROOM_DESKTOP_CONFIG_PATH
        ? path.resolve(process.env.MINDROOM_DESKTOP_CONFIG_PATH)
        : testBridgeDir
          ? path.join(testBridgeDir, 'config.yaml')
          : undefined,
    storagePath:
      unpackaged && process.env.MINDROOM_DESKTOP_STORAGE_PATH
        ? path.resolve(process.env.MINDROOM_DESKTOP_STORAGE_PATH)
        : testBridgeDir
          ? path.join(testBridgeDir, 'mindroom_data')
          : undefined,
    preload: path.join(__dirname, 'preload.cjs'),
    nativeOverlayPath: isTest
      ? undefined
      : path.join(app.isPackaged ? process.resourcesPath : __dirname, 'mindroom-overlay-hud'),
    nativeBinaryPath: resolveControlHudPath({
      ...controlHudPaths,
      isTest,
      testOverride: process.env.MINDROOM_CONTROL_HUD,
    }),
    nativeIconPath: resolveControlHudIconPath(controlHudPaths),
    isQuitting,
    relaunchBlocked: capturePending,
    releaseIdleMeeting,
    onBeforeRelaunch: prepareForQuit,
    getMainWindow,
    liveCapture: { getCopilotCapture, onCopilotCaptureChange },
    resolution: desktopHelperResolution,
    isTestHelper: testBridgeDir !== undefined,
    enableLoginItem: app.isPackaged && process.platform === 'darwin',
    onStatusChange: (snapshot) => {
      if (snapshot.availability === 'available')
        sendDesktopStatusEvent(getMainWindow()?.webContents, {
          type: 'desktop-access-status',
          snapshot,
        });
    },
    onOpenMainWindow: focusMainWindow,
    onOpenSettings: openDesktopAccessSettings,
  });
  registerDesktopAccessHandlers(
    mainOwners,
    () => liveOwners(desktopAccess.shellApprovalContents()),
    desktopAccess
  );
  return desktopAccess;
}

function createCapture(
  { isTest, systemVersion, openUrl }: Options,
  desktopAccess: DesktopAccessHandle
) {
  const helperPath = resolveHelperPath({
    isPackaged: app.isPackaged,
    isTest,
    resourcesPath: process.resourcesPath,
    unpackagedDir: path.resolve(__dirname),
    testOverride: !app.isPackaged ? process.env.MINDROOM_DESKTOP_HELPER : undefined,
  });
  const helperAvailable =
    helperPath !== undefined &&
    (isTest || supportsQuickCaptureScreenshots(process.platform, systemVersion)) &&
    fs.existsSync(helperPath);
  const screenshotHelper = helperAvailable ? createScreenshotHelper(helperPath) : undefined;

  const quickCapture = createQuickCapture({
    url: `${APP_ORIGIN}/quick-capture/`,
    preload: path.join(__dirname, 'preload.cjs'),
    userDataDir: app.getPath('userData'),
    isQuitting,
    isMainWindowVisible: () => Boolean(getMainWindow()?.isVisible()),
    screenshotHelper: screenshotHelper
      ? { available: true, readFrontTarget: () => screenshotHelper.readFrontTarget() }
      : undefined,
  });
  const quickCaptureOwners = () => liveOwners(quickCapture.contents());

  try {
    if (!globalShortcut.register('Control+Alt+Space', () => quickCapture.toggle())) {
      console.warn('Could not register Quick Capture global shortcut (Control+Alt+Space)');
    }
  } catch (error) {
    console.warn('Failed to register Quick Capture global shortcut:', error);
  }

  if (isTest) {
    Object.assign(globalThis, {
      __mindroomTestQuickCapture: {
        toggle: () => quickCapture.toggle(),
        hide: () => quickCapture.hide(),
      },
    });
  }

  handle('desktop:quick-capture-hide', quickCaptureOwners, noArgs, async () => {
    quickCapture.hide();
    return { ok: true, value: undefined };
  });
  handle('desktop:open-screen-recording-settings', quickCaptureOwners, noArgs, async () => {
    if (process.platform === 'darwin' || isTest) {
      await openUrl(SCREEN_RECORDING_SETTINGS_URL);
    }
    return { ok: true, value: undefined };
  });
  handle(
    'desktop:quick-capture-screenshot',
    quickCaptureOwners,
    (args): ScreenshotTarget | undefined =>
      args.length === 1 && (args[0] === 'window' || args[0] === 'screen') ? args[0] : undefined,
    async (target) => {
      if (!screenshotHelper) return { ok: false, code: 'UNSUPPORTED' };
      if (target === 'window') {
        return screenshotHelper.captureWindow(quickCapture.frontTarget());
      }
      const displayId = quickCapture.displayId() ?? screen.getPrimaryDisplay().id;
      const hudPid = desktopAccess.controlHudPid();
      const excluded = [...getOverlayPids(), ...getPickerPids()];
      if (hudPid !== undefined) excluded.push(hudPid);
      return screenshotHelper.captureScreen(displayId, process.pid, excluded);
    }
  );
  return { quickCapture, quickCaptureOwners };
}

const showUpdateDialog = (
  options: Electron.MessageBoxOptions
): Promise<Electron.MessageBoxReturnValue> => {
  const win = getMainWindow();
  return win && win.isVisible()
    ? dialog.showMessageBox(win, options)
    : dialog.showMessageBox(options);
};

function createUpdates({
  mainOwners,
  prepareForQuit,
  capturePending,
  profiles,
  hasRunningSecondaries,
  onUpdateStatusChange,
}: Options) {
  if (
    !isUpdaterSupported({
      isPackaged: app.isPackaged,
      platform: process.platform,
      appImageEnv: process.env.APPIMAGE,
      resourcesPath: process.resourcesPath,
    })
  )
    return undefined;

  let activeUpdateHud: UpdateHudHandle | undefined;
  let resumeCheckTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelUpdateHud = (): void => {
    activeUpdateHud?.cancel();
    activeUpdateHud = undefined;
  };

  if (process.platform === 'linux') {
    // Run before BaseUpdater's quit listener. Quitting Default must not replace the AppImage
    // while a secondary could still use its path. Leave the download staged in that case.
    app.once('quit', () => {
      if (!autoUpdater.autoInstallOnAppQuit) return;
      try {
        if (!hasRunningSecondaries()) return;
      } catch (error) {
        console.warn('[updater] Could not check for running profiles:', error);
      }
      autoUpdater.autoInstallOnAppQuit = false;
    });
  }
  const updater = startUpdater(autoUpdater, onUpdateStatusChange, {
    nativeUpdater: process.platform === 'darwin' ? nativeAutoUpdater : undefined,
    onBeforeInstall: () => {
      profiles?.saveReopenAfterUpdate();
      prepareForQuit();
      if (process.platform !== 'darwin') return;
      const win = getMainWindow();
      activeUpdateHud = launchUpdateHud({
        resourcesPath: process.resourcesPath,
        displayId: win ? screen.getDisplayMatching(win.getBounds()).id : undefined,
      });
    },
    onInstallFailed: () => {
      setQuitting(false);
      cancelUpdateHud();
      void profiles?.reopenSecondaries(true);
    },
  });
  if (typeof nativeAutoUpdater?.on === 'function') {
    nativeAutoUpdater.on('before-quit-for-update', prepareForQuit);
  }
  powerMonitor.on('resume', () => {
    clearTimeout(resumeCheckTimer);
    if (isQuitting()) return;
    resumeCheckTimer = setTimeout(() => void updater.check(), 5_000);
    resumeCheckTimer.unref();
  });

  let coordinatingUpdate = false;
  const installUpdate = async ({ waitForDialog = true } = {}): Promise<Result<void>> => {
    if (isQuitting() || !updater.readyVersion()) return { ok: false, code: 'NOT_READY' };
    if (coordinatingUpdate) return { ok: false, code: 'PROFILES_OPEN' };
    coordinatingUpdate = true;
    const warn = async (message: string): Promise<void> => {
      const warning = showUpdateDialog({ type: 'warning', message });
      if (waitForDialog) await warning;
      else void warning.catch(() => undefined);
    };
    const finishFirst = () => {
      void warn(MEETING_SHUTDOWN_BLOCKED.message).catch(() => undefined);
      return MEETING_SHUTDOWN_BLOCKED;
    };
    try {
      if (await capturePending()) return finishFirst();
      if (isQuitting()) return { ok: false, code: 'NOT_READY' };
      const closed = await profiles?.closeSecondaries();
      if (isQuitting() || !updater.readyVersion()) return { ok: false, code: 'NOT_READY' };
      if (!closed) {
        await warn(
          profiles
            ? 'Close the other MindRoom profiles, then restart to install the update.'
            : 'Restore the MindRoom profile registry before installing the update.'
        );
        return { ok: false, code: 'PROFILES_OPEN' };
      }
      // A meeting may have started while secondary profiles were closing.
      if (await capturePending()) return finishFirst();
      if (isQuitting() || !updater.readyVersion()) return { ok: false, code: 'NOT_READY' };
      updater.install();
      return { ok: true, value: undefined };
    } catch (error) {
      console.error('[updater] Could not coordinate profile shutdown:', error);
      await warn(
        'Could not check for other MindRoom profiles. Close them before installing the update.'
      );
      return { ok: false, code: 'PROFILES_OPEN' };
    } finally {
      if (!isQuitting()) await profiles?.reopenSecondaries();
      coordinatingUpdate = false;
    }
  };

  const checkFromMenu = (): void => {
    void (async () => {
      const outcome = await updater.check({ force: true });
      if (updater.readyVersion()) {
        const { response } = await showUpdateDialog({
          type: 'info',
          buttons: ['Restart Now', 'Later'],
          defaultId: 0,
          cancelId: 1,
          message: 'An update is ready to install.',
        });
        if (response === 0) await installUpdate();
        return;
      }
      const message =
        outcome === 'none'
          ? 'MindRoom Chat is up to date.'
          : outcome === 'found'
            ? 'An update is available and downloading in the background. You can restart from the menu once it is ready.'
            : 'Could not check for updates right now.';
      await showUpdateDialog({ type: outcome === 'error' ? 'error' : 'info', message });
    })().catch(() => undefined);
  };

  handle('desktop:update-status', mainOwners, noArgs, async () => ({
    ok: true,
    value: { version: updater.readyVersion() },
  }));
  handle('desktop:update-check', mainOwners, noArgs, async () => {
    const outcome = await updater.check({ force: true });
    return { ok: true, value: { outcome, version: updater.readyVersion() } };
  });
  handle('desktop:update-install', mainOwners, noArgs, () =>
    installUpdate({ waitForDialog: false })
  );
  return {
    readyVersion: updater.readyVersion,
    check: () => void updater.check(),
    checkFromMenu,
    install: installUpdate,
    cancelInstall() {
      updater.cancelInstallAttempt();
      if (!coordinatingUpdate) void profiles?.reopenSecondaries();
    },
    stop() {
      clearTimeout(resumeCheckTimer);
      updater.stop();
    },
  };
}

export function createPrimaryServices(options: Options) {
  const capture = path.join(
    app.isPackaged ? process.resourcesPath : __dirname,
    'mindroom-copilot-capture'
  );
  const [major, minor] = options.systemVersion.split('.').map(Number);
  const closeCapture =
    !options.isTest &&
    process.platform === 'darwin' &&
    ((major ?? 0) > 15 || (major === 15 && (minor ?? 0) >= 2)) &&
    fs.existsSync(capture)
      ? registerCopilotCapture(options.mainOwners, capture, setCaptureHudWindows)
      : undefined;
  if (closeCapture) {
    handle('desktop:copilot-settings', options.mainOwners, noArgs, async () => {
      await options.openUrl(SCREEN_RECORDING_SETTINGS_URL);
      return { ok: true, value: undefined };
    });
  }
  const desktopAccess = createAccess(options);
  const { quickCapture, quickCaptureOwners } = createCapture(options, desktopAccess);
  const updates = createUpdates(options);
  let desktopShutdown: 'idle' | 'waiting' | 'done' = 'idle';
  return {
    desktopAccess,
    copilotCapture: Boolean(closeCapture),
    quickCapture,
    quickCaptureOwners,
    updates,
    holdQuit(event: Electron.Event): boolean {
      // This is past the renderer's quit veto. Keep the instance lock until the helper exits.
      if (!desktopAccess.isAvailable() || desktopShutdown === 'done') return false;
      event.preventDefault();
      if (desktopShutdown === 'idle') {
        desktopShutdown = 'waiting';
        void desktopAccess
          .stop()
          .catch((error: unknown) => {
            console.warn('[desktop access] Could not stop helper:', error);
          })
          .then(() => {
            // Let the native will-quit veto unwind, even when stop() resolves immediately.
            setImmediate(() => {
              desktopShutdown = 'done';
              app.quit();
            });
          });
      }
      return true;
    },
    close() {
      closeCapture?.();
      globalShortcut.unregisterAll();
      updates?.stop();
    },
  };
}
