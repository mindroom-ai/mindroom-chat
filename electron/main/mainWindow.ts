import path from 'node:path';
import { app, BrowserWindow, clipboard, Menu, screen } from 'electron';
import {
  DESKTOP_ACCOUNT_LOGIN_PARAM,
  type DesktopProfileRecord,
} from '../../src/app/lib/desktopBridge';
import { LOGIN_PATH } from '../../src/app/routes/paths';
import { APP_ORIGIN } from './bundleProtocol';
import { triggerPlainPaste } from './clipboardSource';
import { macosTitlebarGeometry } from './macosTitlebar';
import { buildContextMenu } from './menu';
import { guardWebContents } from './security';
import { attachTrackpadSwipe } from './trackpadSwipe';
import {
  MIN_HEIGHT,
  MIN_WIDTH,
  fitToDisplays,
  loadWindowState,
  saveWindowState,
  type WindowState,
} from './windowState';

const CRASH_RESET_MS = 60_000;
const SAVE_DEBOUNCE_MS = 250;

let mainWindow: BrowserWindow | undefined;
let copilotCapture = false;
let screenShareEnabled = false;
let updaterEnabled = false;
let desktopAccessEnabled = false;
let meetingCaptureEnabled = false;
let onMainContents: ((contents: Electron.WebContents) => void) | undefined;
let onQuitCancelled: (() => void) | undefined;
let onWindowFocus: (() => void) | undefined;
type WindowProfile = Pick<DesktopProfileRecord, 'id' | 'name' | 'account' | 'moving'> & {
  count: number;
  image: Electron.NativeImage;
};
let profile: (() => WindowProfile) | undefined;
let baseTitle = '';
let quitting = false;
let hideAfterFullScreen = false;
let activeFlushWindowState: (() => void) | undefined;

export const configureMainWindow = (options: {
  screenShare: boolean;
  copilotCapture?: boolean;
  profile: typeof profile;
  updater?: boolean;
  desktopAccess?: boolean;
  meetingCapture?: boolean;
  onMainContents?: typeof onMainContents;
  onQuitCancelled?: () => void;
  onWindowFocus?: () => void;
}): void => {
  profile = options.profile;
  screenShareEnabled = options.screenShare;
  copilotCapture = Boolean(options.copilotCapture);
  updaterEnabled = Boolean(options.updater);
  desktopAccessEnabled = Boolean(options.desktopAccess);
  meetingCaptureEnabled = Boolean(options.meetingCapture);
  onMainContents = options.onMainContents;
  onQuitCancelled = options.onQuitCancelled;
  onWindowFocus = options.onWindowFocus;
};

export const setQuitting = (value: boolean): void => {
  quitting = value;
};

export const isQuitting = (): boolean => quitting;

export const flushMainWindowState = (): void => {
  activeFlushWindowState?.();
};

export const attachContextMenu = (win: BrowserWindow): void => {
  win.webContents.on('context-menu', (_event, params) => {
    const items = buildContextMenu(params, {
      pasteAndMatchStyle: () => {
        if (!win.isDestroyed()) triggerPlainPaste(win.webContents);
      },
      replaceMisspelling: (suggestion) => {
        if (!win.isDestroyed()) win.webContents.replaceMisspelling(suggestion);
      },
      addToDictionary: (word) => {
        if (!win.isDestroyed()) win.webContents.session.addWordToSpellCheckerDictionary(word);
      },
      writeClipboardText: (text) => {
        void clipboard.writeText(text).catch(() => undefined);
      },
    });
    if (items.length > 0 && !win.isDestroyed()) {
      Menu.buildFromTemplate(items).popup({ window: win });
    }
  });
};

export const getMainWindow = (): BrowserWindow | undefined =>
  mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;

export const updateWindowTitle = (): void => {
  const active = profile?.();
  const title = baseTitle || 'MindRoom Chat';
  getMainWindow()?.setTitle(
    active && (active.id !== 'default' || active.count > 1) ? `${title} — ${active.name}` : title
  );
};

const accountLoginPath = (moving: NonNullable<WindowProfile['moving']>): string =>
  `${LOGIN_PATH.replace(':server?', encodeURIComponent(moving.baseUrl))}?${new URLSearchParams({ [DESKTOP_ACCOUNT_LOGIN_PARAM]: moving.userId })}`;

export const openMovingAccountLogin = (): void => {
  const moving = profile?.().moving;
  if (moving)
    getMainWindow()?.webContents.send('desktop:shell-event', {
      type: 'open-account-login',
      path: accountLoginPath(moving),
    });
};

export const showMainWindow = (): BrowserWindow => {
  const existing = getMainWindow();
  if (existing) {
    hideAfterFullScreen = false;
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return existing;
  }

  const userData = app.getPath('userData');
  const restored = fitToDisplays(
    loadWindowState(userData),
    screen.getAllDisplays().map((display) => display.workArea)
  );

  const isDarwin = process.platform === 'darwin';
  const macosTitlebar = isDarwin ? macosTitlebarGeometry() : undefined;
  const active = profile?.();
  const win = new BrowserWindow({
    ...(restored
      ? { x: restored.x, y: restored.y, width: restored.width, height: restored.height }
      : { width: 1200, height: 800 }),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    ...(macosTitlebar
      ? {
          titleBarStyle: 'hidden' as const,
          trafficLightPosition: macosTitlebar.trafficLightPosition,
        }
      : {
          autoHideMenuBar: true,
          icon: active?.image ?? path.join(__dirname, 'icon.png'),
        }),
    backgroundColor: '#1A1A1A',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      additionalArguments: [
        ...(active ? ['--mindroom-profiles=1', `--mindroom-profile-id=${active.id}`] : []),
        screenShareEnabled ? '--mindroom-screen-share=1' : '--mindroom-screen-share=0',
        ...(macosTitlebar
          ? [
              '--mindroom-custom-titlebar=1',
              `--mindroom-titlebar-controls-left=${macosTitlebar.controlsLeft}`,
            ]
          : []),
        ...(isDarwin ? ['--mindroom-smart-paste=1'] : []),
        ...(updaterEnabled ? ['--mindroom-updater=1'] : []),
        ...(copilotCapture ? ['--mindroom-copilot-capture=1'] : []),
        ...(desktopAccessEnabled ? ['--mindroom-desktop-access=1'] : []),
        ...(meetingCaptureEnabled ? ['--mindroom-meeting-capture=1'] : []),
      ],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      backgroundThrottling: false,
    },
  });
  mainWindow = win;
  onMainContents?.(win.webContents);
  baseTitle = '';
  updateWindowTitle();
  win.on('page-title-updated', (event, title) => {
    event.preventDefault();
    baseTitle = title;
    updateWindowTitle();
  });
  guardWebContents(win.webContents);

  let normalBounds: Electron.Rectangle = restored
    ? { x: restored.x, y: restored.y, width: restored.width, height: restored.height }
    : win.getBounds();
  let saveTimer: ReturnType<typeof setTimeout> | undefined;

  const readNormalBounds = (): Electron.Rectangle => {
    if (!win.isDestroyed() && !win.isFullScreen() && !win.isMinimized()) {
      normalBounds =
        typeof win.getNormalBounds === 'function' ? win.getNormalBounds() : win.getBounds();
    }
    return normalBounds;
  };

  const flush = (): void => {
    if (saveTimer !== undefined) {
      clearTimeout(saveTimer);
      saveTimer = undefined;
    }
    if (win.isDestroyed()) return;
    const bounds = readNormalBounds();
    const state: WindowState = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      fullScreen: win.isFullScreen(),
    };
    saveWindowState(userData, state);
  };

  const scheduleSave = (): void => {
    readNormalBounds();
    if (saveTimer !== undefined) clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, SAVE_DEBOUNCE_MS);
  };

  activeFlushWindowState = flush;

  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    win.show();
    if (restored?.fullScreen) win.setFullScreen(true);
  });

  const sendFullscreen = (value: boolean): void => {
    if (!win.isDestroyed()) {
      win.webContents.send('desktop:shell-event', { type: 'fullscreen', value });
    }
  };

  const sendWindowFocus = (): void => {
    if (!win.isDestroyed()) {
      win.webContents.send('desktop:shell-event', {
        type: 'window-focus',
        focused: win.isVisible() && !win.isMinimized() && win.isFocused(),
      });
    }
  };

  const sendWindowBackgrounded = (): void => {
    if (!win.isDestroyed()) {
      win.webContents.send('desktop:shell-event', { type: 'window-backgrounded' });
    }
    sendWindowFocus();
  };

  win.on('resize', scheduleSave);
  win.on('move', scheduleSave);
  win.on('show', sendWindowFocus);
  win.on('hide', () => {
    sendWindowBackgrounded();
    flush();
  });
  win.on('minimize', sendWindowBackgrounded);
  win.on('restore', sendWindowFocus);
  win.on('focus', () => {
    sendWindowFocus();
    onWindowFocus?.();
  });
  win.on('blur', sendWindowFocus);
  win.on('enter-full-screen', () => {
    sendFullscreen(true);
    flush();
  });
  win.on('leave-full-screen', () => {
    sendFullscreen(false);
    if (hideAfterFullScreen && !quitting && !win.isDestroyed()) {
      hideAfterFullScreen = false;
      win.hide();
    }
    flush();
  });
  win.webContents.on('did-finish-load', () => {
    sendFullscreen(win.isFullScreen());
    sendWindowFocus();
  });

  attachContextMenu(win);
  attachTrackpadSwipe(win);

  win.webContents.on('will-prevent-unload', () => {
    quitting = false;
    hideAfterFullScreen = false;
    onQuitCancelled?.();
  });

  win.on('close', (event) => {
    flush();
    if (process.platform !== 'darwin' || quitting) return;
    event.preventDefault();
    if (win.isDestroyed()) return;
    win.webContents.send('desktop:shell-event', { type: 'window-hidden' });
    if (win.isFullScreen()) {
      hideAfterFullScreen = true;
      win.setFullScreen(false);
    } else {
      win.hide();
    }
  });

  let lastCrashReloadAt = 0;
  win.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit' || win.isDestroyed()) return;
    const now = Date.now();
    if (now - lastCrashReloadAt <= CRASH_RESET_MS) return;
    lastCrashReloadAt = now;
    win.webContents.reload();
  });

  win.on('closed', () => {
    if (saveTimer !== undefined) {
      clearTimeout(saveTimer);
      saveTimer = undefined;
    }
    if (activeFlushWindowState === flush) activeFlushWindowState = undefined;
    hideAfterFullScreen = false;
    if (mainWindow === win) mainWindow = undefined;
    // On Linux, hidden auxiliary windows (e.g. Quick Capture) must not keep the process alive once
    // the main window has closed. Running here (after `close`) preserves `will-prevent-unload`.
    if (process.platform !== 'darwin' && !quitting) app.quit();
  });

  const moving = !active?.account && active?.moving;
  const route = moving ? accountLoginPath(moving) : '/';
  void win.loadURL(`${APP_ORIGIN}${route}`);
  return win;
};
