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
import { createMeetingCapture, type MeetingCaptureManager } from './meetingCapture';
import {
  meetingTransportPending,
  registerMeetingCaptureHandlers,
  sendMeetingCaptureEvent,
  watchMeetingOwner,
} from './meetingCaptureIpc';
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

const refusedUnsandboxed = shouldRefuseUnsandboxedAppImage({
  isPackaged: app.isPackaged,
  platform: process.platform,
  appImageEnv: process.env.APPIMAGE,
  hasNoSandboxSwitch: app.commandLine.hasSwitch('no-sandbox'),
});
if (refusedUnsandboxed) {
  console.error(UNSANDBOXED_APPIMAGE_ERROR);
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    void app.whenReady().then(() => {
      dialog.showErrorBox('MindRoom', UNSANDBOXED_APPIMAGE_ERROR);
      app.exit(1);
    });
  } else {
    app.exit(1);
  }
}

if (!refusedUnsandboxed) {
  // Keep opaque sandboxed frames out of the main frame's HTTP cache.
  app.commandLine.appendSwitch(
    'enable-features',
    [app.commandLine.getSwitchValue('enable-features'), 'SplitCacheByNetworkIsolationKey']
      .filter(Boolean)
      .join(',')
  );

  registerBundleScheme();
}

const unpackaged = !app.isPackaged;
const isTest = unpackaged && process.env.MINDROOM_DESKTOP_TEST === '1';
if (unpackaged && process.env.MINDROOM_DESKTOP_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.MINDROOM_DESKTOP_USER_DATA));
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
    if (!coldQuit) {
      try {
        registry.markRunning(activeProfileId);
      } catch (error) {
        if (!isPrimaryProfile) throw error;
        console.warn('[desktop profiles] Could not record primary running state:', error);
      }
    }
    return true;
  };
  try {
    const acquired = isPrimaryProfile ? lock() : registry.locked(lock);
    if (coldQuit && acquired) app.exit(0);
    else if (!acquired) app.quit();
    return acquired && !coldQuit;
  } catch (error) {
    console.error('[desktop profiles]', error);
    app.exit(1);
    return false;
  }
})();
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

const focusMainWindow = (): void => {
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
let meetingCapture: MeetingCaptureManager | undefined;
let desktopProfiles: ReturnType<typeof createDesktopProfiles> | undefined;
let appInitialized = false;
let linuxProfileLauncher: ReturnType<typeof createLinuxProfileLauncher> | undefined;

// Only an owner that received an end event could still have a drain after native capture stops.
const meetingHistory = new WeakSet<Electron.WebContents>();
const possibleDrainOwner = () => mainOwners().find((owner) => meetingHistory.has(owner));
const capturePending = async (): Promise<boolean> =>
  Boolean(meetingCapture?.status().activeSession) ||
  (await meetingTransportPending(possibleDrainOwner())) ||
  Boolean(meetingCapture?.status().activeSession);

let confirmingCaptureQuit = false;
const confirmCaptureQuit = async (): Promise<boolean> => {
  if (confirmingCaptureQuit) return false;
  confirmingCaptureQuit = true;
  try {
    const active = meetingCapture?.status().activeSession;
    if (!active && !(await capturePending())) return true;
    // A native warning works even if Stop came from the helper and the page has no user gesture.
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      message: 'Meeting transcription is still in progress.',
      detail:
        'Quitting now can discard unsaved audio. Cancel, then stop any active transcription and wait for it to finish.',
      buttons: ['Cancel', 'Quit Anyway'],
      defaultId: 0,
      cancelId: 0,
    });
    const current = meetingCapture?.status().activeSession;
    return response === 1 && (!current || current.sessionId === active?.sessionId);
  } catch {
    return false;
  } finally {
    confirmingCaptureQuit = false;
  }
};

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

const initializeApp = (): void => {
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
            dialog.showErrorBox('MindRoom Profiles', 'Could not open the desktop profile.');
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

  // Only the primary profile owns this system-wide input watcher. Creating the manager is passive.
  const meetingBlocked = new WeakSet<Electron.WebContents>();
  // Quit is still vetoable in before-quit. Preserve the live owner's IPC and audio until teardown.
  const meetingOwners = () => mainOwners().filter((owner) => !meetingBlocked.has(owner));
  const releaseMeeting = (owner: Electron.WebContents) => {
    meetingBlocked.add(owner);
    meetingHistory.delete(owner);
    meetingCapture?.release();
  };
  const releaseIdleMeeting = async (owner = mainOwners()[0]): Promise<boolean> => {
    if (!owner || !meetingCapture || meetingBlocked.has(owner)) return true;
    const frame = owner.mainFrame;
    if (await capturePending()) return false;
    if (
      owner !== mainOwners()[0] ||
      frame !== owner.mainFrame ||
      isQuitting() ||
      meetingCapture.status().activeSession
    ) {
      return false;
    }
    releaseMeeting(owner);
    return true;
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
      capturePending,
      releaseIdleMeeting,
      closeSecondaries: profiles?.closeSecondaries,
      hasRunningSecondaries: () => registry.runningSecondaries().length > 0,
      onUpdateStatusChange: () => {
        rebuildMenu();
        getMainWindow()?.webContents.send('desktop:shell-event', { type: 'update-status' });
      },
    });
  }
  const activeDesktopAccess = primaryServices?.desktopAccess;
  if (isPrimaryProfile && !isTest) {
    meetingCapture = createMeetingCapture(
      app.isPackaged ? process.resourcesPath : __dirname,
      systemVersion,
      {
        openSettings: openUrl,
        focus: focusMainWindow,
        emit: (event) => {
          const owner = meetingOwners()[0];
          if (owner && event.type === 'session-ended') meetingHistory.add(owner);
          sendMeetingCaptureEvent(owner, event);
        },
      }
    );
    registerMeetingCaptureHandlers(
      mainOwners,
      meetingCapture,
      releaseMeeting,
      releaseIdleMeeting,
      meetingBlocked
    );
  }
  configureMainWindow({
    screenShare,
    updater: Boolean(primaryServices?.updates),
    desktopAccess: activeDesktopAccess?.isAvailable(),
    meetingCapture: Boolean(meetingCapture),
    onMainContents: (contents) => {
      if (meetingCapture)
        watchMeetingOwner(contents, releaseMeeting, (owner) => meetingBlocked.delete(owner));
    },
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
  void activeDesktopAccess?.start();
  if (!profiles) {
    void dialog
      .showMessageBox(win, {
        type: 'warning',
        title: 'MindRoom Profiles',
        message: 'MindRoom could not read the profile registry.',
        detail: `You can still use your accounts in the default profile. To restore profile management, replace the registry with a readable, compatible copy from a backup, or contact support, then restart MindRoom.\n\n${registry.file}`,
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

if (gotLock) {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes(QUIT_PROFILE)) app.quit();
    else if (appInitialized && app.isReady() && !isQuitting()) focusMainWindow();
  });

  app.on('before-quit', (event) => {
    if (isQuitting() || (!meetingCapture?.status().activeSession && !possibleDrainOwner())) {
      prepareForQuit();
      return;
    }
    event.preventDefault();
    void confirmCaptureQuit().then((confirmed) => {
      if (!confirmed || isQuitting()) return;
      prepareForQuit();
      app.quit();
    });
  });
  void app.whenReady().then(initializeApp);
  app.on('will-quit', (event) => {
    // Owner destruction usually released capture already. The renderer can no longer veto quit.
    meetingCapture?.release();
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
    if (process.platform !== 'darwin') app.quit();
  });
}
