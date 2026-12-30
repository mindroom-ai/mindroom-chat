import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  net,
  Notification,
  session,
  shell,
  webContents,
} from 'electron';
import type { DesktopPasteSource, DesktopShellEvent } from '../../src/app/lib/desktopBridge';
import { createAuthCallback, registerSignInHandlers } from './authCallback';
import { registerBundleScheme, serveBundle } from './bundleProtocol';
import {
  getPasteSource,
  notePasteInput,
  startClipboardSource,
  stopClipboardSource,
  triggerPlainPaste,
} from './clipboardSource';
import { createDesktopProfiles } from './desktopProfiles';
import { moveDesktopStorage, prepareDesktopStorage, type StorageMove } from './desktopStorage';
import { handle, handleSync, registerDebugModeHandler } from './ipc';
import { createLinuxProfileLauncher, linuxProfileDesktopName } from './linuxProfileLauncher';
import {
  configureMainWindow,
  flushMainWindowState,
  getMainWindow,
  isQuitting,
  setQuitting,
  showMainWindow,
  updateWindowTitle,
} from './mainWindow';
import { resolveControlHudIconPath } from './nativeControlHud';
import { createMeetingOwner } from './meetingOwner';
import { buildMenuTemplate, toggleWindowDevTools } from './menu';
import {
  autoLaunchProfiles,
  checkDirectory,
  createProfileRegistry,
  PRIMARY_PROFILE,
  profileCommand,
  QUIT_PROFILE,
  selectedProfile,
  spawnProfile,
} from './profiles';
import { createPrimaryServices } from './primaryServices';
import { parseProvisioningRequest, performProvisioningRequest } from './provisioningRequest';
import {
  guardSession,
  registerExternalOpenHandler,
  setBlockedUrlRecorder,
  shouldRefuseUnsandboxedAppImage,
  stripMediaRedirectAuth,
  supportsSystemScreenShare,
  UNSANDBOXED_APPIMAGE_ERROR,
} from './security';
import { setTrackpadSwipeRecorder, type TrackpadSwipePhase } from './trackpadSwipe';

function exitWithStartupError(message: string, silent = false): false {
  console.error(message);
  const noDisplay =
    process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  if (silent || noDisplay || app.commandLine.hasSwitch('headless')) app.exit(1);
  else
    void app.whenReady().then(() => {
      try {
        dialog.showErrorBox('MindRoom', message);
      } finally {
        app.exit(1);
      }
    });
  return false;
}

const refusedUnsandboxed = shouldRefuseUnsandboxedAppImage({
  isPackaged: app.isPackaged,
  platform: process.platform,
  appImageEnv: process.env.APPIMAGE,
  hasNoSandboxSwitch: app.commandLine.hasSwitch('no-sandbox'),
});
if (refusedUnsandboxed) exitWithStartupError(UNSANDBOXED_APPIMAGE_ERROR);

if (!refusedUnsandboxed) {
  const enabledFeatures = app.commandLine.getSwitchValue('enable-features');
  // Keep opaque sandboxed frames out of the main frame's HTTP cache.
  app.commandLine.appendSwitch(
    'enable-features',
    [enabledFeatures, 'SplitCacheByNetworkIsolationKey'].filter(Boolean).join(',')
  );

  if (process.platform === 'darwin') {
    // Avoid scroll flashes until Electron ships the fix for crbug.com/524030512.
    const feature = 'VSyncAlignedPresentationForScrolling';
    const disabledFeatures = app.commandLine.getSwitchValue('disable-features');
    const hasFeature = (list: string): boolean =>
      list.split(',').some((name) => name.trim() === feature);
    if (!hasFeature(enabledFeatures) && !hasFeature(disabledFeatures)) {
      app.commandLine.appendSwitch(
        'disable-features',
        [disabledFeatures, feature].filter(Boolean).join(',')
      );
    }
  }

  registerBundleScheme();
}

const unpackaged = !app.isPackaged;
const isTest = unpackaged && process.env.MINDROOM_DESKTOP_TEST === '1';
if (unpackaged && process.env.MINDROOM_DESKTOP_USER_DATA) {
  const dir = path.resolve(process.env.MINDROOM_DESKTOP_USER_DATA);
  app.setPath('userData', dir);
  app.setPath('sessionData', dir);
}
const primaryUserDataDir = app.getPath('userData');
const registry = createProfileRegistry(primaryUserDataDir);
const coldQuit = process.argv.includes(QUIT_PROFILE);
const activeProfileId = (() => {
  if (refusedUnsandboxed) return undefined;
  try {
    return selectedProfile(process.argv, registry.read);
  } catch (error) {
    console.error('[desktop profiles]', error);
    app.exit(1);
    return undefined;
  }
})();
const isPrimaryProfile = activeProfileId === PRIMARY_PROFILE;
let allowMove = true;
const gotLock = (() => {
  if (!activeProfileId) return false;
  const lock = (): boolean => {
    const dir = registry.profileDir(activeProfileId);
    if (!isPrimaryProfile) {
      // Share the registry lock with deletion from this check through the running marker write.
      selectedProfile(process.argv, registry.read);
      checkDirectory(dir);
      fs.mkdirSync(dir, { recursive: true });
      app.setPath('userData', dir);
      app.setPath('sessionData', dir);
    }
    if (!app.requestSingleInstanceLock()) return false;
    if (!coldQuit && !isPrimaryProfile) registry.markRunning(activeProfileId);
    return true;
  };
  try {
    const acquired = isPrimaryProfile ? lock() : registry.locked(lock);
    if (coldQuit && acquired) app.exit(0);
    else if (!acquired) app.quit();
    else if (isPrimaryProfile) {
      // Electron can release the instance lock before Chromium finishes flushing storage.
      if (!registry.waitForPreviousPrimary())
        return exitWithStartupError(
          'The previous MindRoom is still closing. Wait a moment and open MindRoom again.',
          isTest
        );
      try {
        registry.markRunning(PRIMARY_PROFILE);
      } catch (error) {
        console.warn('[desktop profiles] Could not record primary running state:', error);
        allowMove = false;
      }
    }
    return acquired && !coldQuit;
  } catch (error) {
    console.error('[desktop profiles]', error);
    app.exit(1);
    return false;
  }
})();
// Playwright replaces --disable-features before loading the app.
if (gotLock && isTest && process.env.MINDROOM_DESKTOP_TEST_DISABLE_FEATURES) {
  const disabled = app.commandLine.getSwitchValue('disable-features');
  app.commandLine.appendSwitch(
    'disable-features',
    [disabled, process.env.MINDROOM_DESKTOP_TEST_DISABLE_FEATURES].filter(Boolean).join(',')
  );
}
const storageMove = gotLock
  ? prepareDesktopStorage(app.getPath('sessionData'), app.getVersion(), app.commandLine, allowMove)
  : undefined;
if (gotLock && activeProfileId && process.platform === 'linux') {
  // Electron uses this ID both for the native window and LauncherEntry badge updates.
  app.setDesktopName(linuxProfileDesktopName(activeProfileId));
}
const distDir =
  unpackaged && process.env.MINDROOM_DESKTOP_DIST
    ? path.resolve(process.env.MINDROOM_DESKTOP_DIST)
    : app.isPackaged
      ? path.join(app.getAppPath(), 'dist')
      : path.resolve(__dirname, '../../dist');

const telemetry = isTest
  ? {
      blockedUrls: [] as string[],
      networkPermissions: [] as string[],
      externalOpens: [] as string[],
      badgeCounts: [] as number[],
      notificationPreparations: 0,
      profileLaunches: [] as { id: string; quit: boolean }[],
      trackpadSwipe: [] as Array<{ attached: boolean; warning?: string }>,
    }
  : undefined;
if (telemetry) {
  let emitTrackpadSwipeForTest: ((phase: TrackpadSwipePhase) => void) | undefined;
  Object.assign(globalThis, {
    __mindroomTestTelemetry: telemetry,
    __mindroomTestTrackpadSwipe: {
      emit: (phase: TrackpadSwipePhase): boolean => {
        if (!emitTrackpadSwipeForTest) return false;
        emitTrackpadSwipeForTest(phase);
        return true;
      },
    },
  });
  setBlockedUrlRecorder((url) => telemetry.blockedUrls.push(url));
  setTrackpadSwipeRecorder(({ attached, warning, emitForTest }) => {
    telemetry.trackpadSwipe.push(warning ? { attached, warning } : { attached });
    if (emitForTest) emitTrackpadSwipeForTest = emitForTest;
  });
}

let appInitialized = false;
const focusMainWindow = (): void => {
  if (!appInitialized || isQuitting()) return;
  const win = showMainWindow();
  if (win.isMinimized()) win.restore();
  app.focus({ steal: true });
};

const setAppBadge = (count: number): void => {
  const n = Math.min(0x7fffffff, Math.max(0, Math.floor(count)));
  app.setBadgeCount(n);
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setBadge(n > 0 ? (n > 99 ? '99+' : String(n)) : '');
  }
  telemetry?.badgeCounts.push(n);
};

const sendShellEventToFocusedMainWindow = (event: DesktopShellEvent): void => {
  const win = getMainWindow();
  if (win && BrowserWindow.getFocusedWindow() === win) {
    win.webContents.send('desktop:shell-event', event);
  }
};

const openMainWindowSurface = (type: 'open-desktop-access-settings' | 'open-profiles'): void => {
  focusMainWindow();
  const win = getMainWindow();
  if (!win) return;
  const send = () => {
    if (!win.isDestroyed()) win.webContents.send('desktop:shell-event', { type });
  };
  // Same-document navigation can report loading without emitting did-finish-load.
  if (win.webContents.isLoadingMainFrame()) win.webContents.once('did-finish-load', send);
  else send();
};

// Carries no URL: the page takes the return itself, once, through `desktop:take-app-url`.
const notifyAppUrl = (): void => getMainWindow()?.webContents.send('desktop:app-url');

const authCallback = createAuthCallback(notifyAppUrl, focusMainWindow);
let primaryServices: ReturnType<typeof createPrimaryServices> | undefined;
let desktopProfiles: ReturnType<typeof createDesktopProfiles> | undefined;
let linuxProfileLauncher: ReturnType<typeof createLinuxProfileLauncher> | undefined;

const prepareForQuit = (): void => {
  if (isQuitting()) return;
  setQuitting(true);
  flushMainWindowState();
  primaryServices?.quickCapture.flushState();
};

const profileLaunchOptions = () => ({
  platform: process.platform,
  packaged: app.isPackaged,
  execPath: process.execPath,
  appPath: app.getAppPath(),
  appImage: process.env.APPIMAGE,
  isDeb:
    app.isPackaged &&
    process.platform === 'linux' &&
    fs.existsSync(path.join(process.resourcesPath, 'package-type')),
});
const launch = async (id: string, quit: boolean): Promise<void> => {
  if (id === activeProfileId && !quit) {
    focusMainWindow();
  } else if (telemetry && process.env.MINDROOM_DESKTOP_LAUNCH_PROFILES !== '1') {
    telemetry.profileLaunches.push({ id, quit });
  } else {
    await spawnProfile(profileLaunchOptions(), id, quit);
  }
};

const mainOwners = (): readonly Electron.WebContents[] => {
  const win = getMainWindow();
  return win ? [win.webContents] : [];
};
const openUrl = async (url: string): Promise<void> => {
  if (telemetry) telemetry.externalOpens.push(url);
  else await shell.openExternal(url);
};
const meeting = createMeetingOwner({
  isPrimaryProfile,
  isTest,
  mainOwners,
  openSettings: openUrl,
  focus: focusMainWindow,
  isQuitting,
  warn: (options) => dialog.showMessageBox(options),
});
const noArgs = (args: unknown[]) => (args.length === 0 ? true : undefined);
const registerWindowHandlers = (screenShare: boolean): void => {
  const appWindows = isTest
    ? (): readonly Electron.WebContents[] =>
        BrowserWindow.getAllWindows().flatMap((w) => (w.isDestroyed() ? [] : [w.webContents]))
    : (): readonly Electron.WebContents[] => [
        ...mainOwners(),
        ...(primaryServices?.quickCaptureOwners() ?? []),
      ];
  stripMediaRedirectAuth(session.defaultSession);
  guardSession(
    session.defaultSession,
    (wc) => wc === getMainWindow()?.webContents,
    telemetry ? (perm) => telemetry.networkPermissions.push(perm) : undefined,
    { screenShare }
  );
  registerExternalOpenHandler(appWindows, openUrl);
  registerSignInHandlers(mainOwners, authCallback, openUrl);
  handle('desktop:provisioning-request', mainOwners, parseProvisioningRequest, (request) =>
    performProvisioningRequest(request, (url, init) => net.fetch(url, init))
  );
  handle('desktop:show-main-window', appWindows, noArgs, async () => {
    focusMainWindow();
    return { ok: true, value: undefined };
  });
  handle(
    'desktop:set-badge',
    mainOwners,
    (args): number | undefined =>
      args.length === 1 && typeof args[0] === 'number' && Number.isFinite(args[0]) && args[0] >= 0
        ? args[0]
        : undefined,
    async (count) => {
      setAppBadge(count);
      return { ok: true, value: undefined };
    }
  );
  handle('desktop:prepare-notifications', mainOwners, noArgs, async () => {
    if (telemetry) telemetry.notificationPreparations += 1;
    if (process.platform === 'darwin' && !isTest) {
      // Electron 42+ lazily constructs NotificationPresenterMac on this call, requesting
      // macOS notification authorization through UNUserNotificationCenter on first use.
      Notification.isSupported();
    }
    return { ok: true, value: undefined };
  });
};

const initializeApp = async (storageMove: StorageMove | undefined): Promise<void> => {
  if (!activeProfileId || isQuitting()) return;
  if (isTest && process.env.MINDROOM_DESKTOP_OFFLINE === '1') {
    session.defaultSession.enableNetworkEmulation({ offline: true });
  }
  try {
    serveBundle(distDir);
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error);
    if (isTest) console.error(message);
    else dialog.showErrorBox('MindRoom', message);
    app.exit(1);
    return;
  }

  const appImage = process.platform === 'linux' && process.env.APPIMAGE;
  const closeStorageProgress = storageMove
    ? await moveDesktopStorage(
        storageMove,
        isQuitting,
        appImage ? profileCommand(profileLaunchOptions(), activeProfileId, false)[0] : undefined
      )
    : undefined;
  if (closeStorageProgress === false || isQuitting()) return;

  const systemVersion =
    typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : '';
  const screenShare = supportsSystemScreenShare(
    process.platform,
    systemVersion,
    isTest ? process.env.MINDROOM_DESKTOP_SCREEN_SHARE : undefined
  );

  let profiles: ReturnType<typeof createDesktopProfiles> | undefined;
  try {
    profiles = createDesktopProfiles(registry, activeProfileId, launch, () => {
      applyProfileIcon();
      updateWindowTitle();
      rebuildMenu();
      getMainWindow()?.webContents.send('desktop:shell-event', { type: 'profiles-changed' });
    });
  } catch (error) {
    console.error('[desktop profiles] Could not read registry:', error);
    if (!isPrimaryProfile) {
      app.exit(1);
      return;
    }
  }
  if (profiles && !isPrimaryProfile && process.platform === 'linux' && (app.isPackaged || isTest)) {
    const xdgData = process.env.XDG_DATA_HOME;
    linuxProfileLauncher = createLinuxProfileLauncher(
      activeProfileId,
      isTest
        ? path.join(primaryUserDataDir, 'xdg-data')
        : xdgData && path.isAbsolute(xdgData)
          ? xdgData
          : path.join(app.getPath('home'), '.local', 'share'),
      registry.profileDir(activeProfileId),
      profileCommand(profileLaunchOptions(), activeProfileId, false)
    );
  }
  const applyProfileIcon = (): void => {
    const active = profiles?.active();
    if (!active?.image) return;
    if (process.platform === 'darwin') app.dock?.setIcon(active.image);
    if (process.platform === 'linux') {
      getMainWindow()?.setIcon(active.image);
      try {
        linuxProfileLauncher?.update(active.name, active.image.toPNG());
      } catch (error) {
        console.warn('[desktop profiles] Could not update Linux launcher:', error);
      }
    }
  };

  let debugModeEnabled = false;

  const rebuildMenu = (): void => {
    const updates = primaryServices?.updates;
    const menuTemplate = buildMenuTemplate(
      {
        updateReady: Boolean(updates?.readyVersion()),
        canCheck: Boolean(updates),
        quickCapture: isPrimaryProfile,
        profiles: profiles?.menu(),
        debugMode: debugModeEnabled,
      },
      {
        onShellEvent: sendShellEventToFocusedMainWindow,
        onCheckForUpdates: () => updates?.checkFromMenu(),
        onRestartToUpdate: () => void updates?.install(),
        onQuickCapture: () => primaryServices?.quickCapture.toggle(),
        onOpenProfile: (id) => {
          void profiles?.open(id).catch((error: unknown) => {
            console.error('[desktop profiles] Could not open profile:', error);
            dialog.showErrorBox('MindRoom Accounts', 'Could not open the separate app.');
          });
        },
        onManageProfiles: () => openMainWindowSurface('open-profiles'),
        onPasteAndMatchStyle: () => {
          const focused = webContents.getFocusedWebContents();
          if (focused && focused === getMainWindow()?.webContents) triggerPlainPaste(focused);
          else Menu.sendActionToFirstResponder('pasteAndMatchStyle:');
        },
        onToggleDevTools: () => {
          if (!debugModeEnabled) return;
          toggleWindowDevTools(BrowserWindow.getFocusedWindow() ?? getMainWindow());
        },
      },
      process.platform
    );
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate));
  };

  if (isPrimaryProfile) {
    primaryServices = createPrimaryServices({
      isTest,
      systemVersion,
      mainOwners,
      openUrl,
      focusMainWindow,
      openDesktopAccessSettings: () => openMainWindowSurface('open-desktop-access-settings'),
      prepareForQuit,
      capturePending: meeting.capturePending,
      releaseIdleMeeting: meeting.releaseIdle,
      profiles,
      hasRunningSecondaries: () => registry.runningSecondaries().length > 0,
      onUpdateStatusChange: () => {
        rebuildMenu();
        getMainWindow()?.webContents.send('desktop:shell-event', { type: 'update-status' });
      },
    });
  }
  const activeDesktopAccess = primaryServices?.desktopAccess;
  const meetingCapture = meeting.initialize(
    app.isPackaged ? process.resourcesPath : __dirname,
    systemVersion,
    resolveControlHudIconPath({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      unpackagedDir: __dirname,
    })
  );
  configureMainWindow({
    screenShare,
    copilotCapture: primaryServices?.copilotCapture,
    updater: Boolean(primaryServices?.updates),
    desktopAccess: activeDesktopAccess?.isAvailable(),
    meetingCapture,
    onMainContents: meeting.watch,
    profile: profiles?.active,
    onQuitCancelled: () => primaryServices?.updates?.cancelInstall(),
    onWindowFocus: () => {
      profiles?.refresh();
      primaryServices?.updates?.check();
    },
  });
  startClipboardSource();
  handleSync<DesktopPasteSource>('desktop:paste-source', mainOwners, 'none', getPasteSource);
  registerWindowHandlers(screenShare);
  registerDebugModeHandler(mainOwners, (enabled) => {
    if (debugModeEnabled === enabled) return;
    debugModeEnabled = enabled;
    rebuildMenu();
  });
  app.on('web-contents-created', (_e, wc) => {
    const clearMainBadge = () => {
      if (wc === getMainWindow()?.webContents) setAppBadge(0);
    };
    wc.on('did-navigate', clearMainBadge);
    wc.on('render-process-gone', clearMainBadge);
    // Sensitive desktop actions start only after a click or key press in an authorized window.
    wc.on('input-event', (_event, { type }) => {
      notePasteInput(wc, type);
      const gesture = type === 'mouseUp' || type === 'keyDown' || type === 'rawKeyDown';
      if (!gesture) return;
      if (wc === getMainWindow()?.webContents) {
        authCallback.noteGesture();
        profiles?.noteGesture();
        activeDesktopAccess?.noteGesture();
      } else if (wc === activeDesktopAccess?.shellApprovalContents()) {
        activeDesktopAccess?.noteShellApprovalGesture();
      }
    });
  });
  profiles?.register(mainOwners);
  profiles?.refresh();
  rebuildMenu();
  applyProfileIcon();
  desktopProfiles = profiles;
  appInitialized = true;
  const win = showMainWindow();
  closeStorageProgress?.();
  void activeDesktopAccess?.start();
  if (!profiles) {
    void dialog
      .showMessageBox(win, {
        type: 'warning',
        title: 'MindRoom Accounts',
        message: 'MindRoom could not read the separate apps list.',
        detail: `You can still use your accounts in the default app. To restore separate apps, replace the list with a readable, compatible copy from a backup, or contact support, then restart MindRoom.\n\n${registry.file}`,
      })
      .catch((error: unknown) => console.warn('[desktop profiles]', error));
    return;
  }
  void autoLaunchProfiles({
    registry,
    isPrimary: isPrimaryProfile,
    testOrHeadless:
      isTest ||
      app.commandLine.hasSwitch('headless') ||
      (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY),
    optIn: process.env.MINDROOM_DESKTOP_AUTO_LAUNCH_PROFILES === '1',
    isQuitting,
    open: profiles.open,
  }).catch((error: unknown) => console.error('[desktop profiles]', error));
};

if (storageMove && 'blocked' in storageMove) {
  exitWithStartupError(
    [
      'MindRoom could not restore its local storage after an interrupted update.',
      `Your saved data is still in the safety copy folder:\n${storageMove.backup}`,
      'Free up disk space or check the folder permissions, then open MindRoom again.',
      ...(storageMove.blocked === 'override'
        ? ['Restart without the IndexedDB feature override.']
        : []),
    ].join('\n\n'),
    isTest
  );
} else if (gotLock) {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes(QUIT_PROFILE)) app.quit();
    else focusMainWindow();
  });

  app.on('before-quit', (event) => {
    if (isQuitting() || !meeting.needsQuitCheck()) {
      prepareForQuit();
      return;
    }
    event.preventDefault();
    void meeting.confirmQuit().then((confirmed) => {
      if (!confirmed || isQuitting()) return;
      prepareForQuit();
      app.quit();
    });
  });
  void app.whenReady().then(() => initializeApp(storageMove));
  app.on('will-quit', (event) => {
    meeting.release();
    if (primaryServices?.holdQuit(event)) return;
    stopClipboardSource();
    primaryServices?.close();
    desktopProfiles?.close();
    if (process.platform === 'linux') {
      setAppBadge(0);
      try {
        linuxProfileLauncher?.close();
      } catch (error) {
        console.warn('[desktop profiles] Could not remove Linux launcher:', error);
      }
    }
    authCallback.close();
  });
  app.on('activate', () => {
    if (!appInitialized || isQuitting()) return;
    showMainWindow();
    primaryServices?.updates?.check();
  });
  app.on('window-all-closed', () => {
    if (appInitialized && process.platform !== 'darwin') app.quit();
  });
}
