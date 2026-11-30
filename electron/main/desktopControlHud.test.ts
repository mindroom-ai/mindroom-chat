import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DesktopAccessHelperStatus,
  DesktopAccessSnapshot,
} from '../../src/app/lib/desktopBridge';

const electronMocks = vi.hoisted(() => ({
  BrowserWindow: vi.fn(),
  globalShortcut: {
    register: vi.fn(() => true),
    unregister: vi.fn(),
  },
  screen: {
    getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
  },
}));

vi.mock('electron', () => electronMocks);

import {
  HUD_CSP,
  HUD_STOP_ACCELERATOR,
  HUD_STOP_URL,
  buildDesktopControlHudHtml,
  createDesktopControlHud,
  deriveDesktopControlHudState,
  type DesktopControlHudBounds,
  type DesktopControlHudWindow,
} from './desktopControlHud';

type StatusPatch = Partial<{
  config: Partial<DesktopAccessHelperStatus['config']>;
  bridge: Partial<DesktopAccessHelperStatus['bridge']>;
  authority: Partial<DesktopAccessHelperStatus['authority']>;
}>;

const makeSnapshot = (options?: {
  availability?: DesktopAccessSnapshot['availability'];
  helperRunning?: boolean;
  status?: StatusPatch | null;
  consent?: DesktopAccessSnapshot['consent'];
}): DesktopAccessSnapshot => {
  const statusPatch = options?.status;
  const status: DesktopAccessHelperStatus | null =
    statusPatch === null
      ? null
      : {
          config: {
            state: 'ready',
            revision: 1,
            enabled: true,
            controllers: [],
            allowed_app_ids: ['primary-screen'],
            file_roots: [],
            shell_enabled: false,
            ...statusPatch?.config,
          },
          pairing: {
            state: 'paired',
            session_state: 'ready',
            homeserver: 'https://mindroom.chat',
            user_id: '@alice:mindroom.chat',
            device_id: 'DEV1',
          },
          helper: { state: 'running', version: '2026.11.572' },
          bridge: {
            state: 'control',
            active_action: null,
            last_error: null,
            ...statusPatch?.bridge,
          },
          authority: {
            control_available: true,
            lease_remaining_seconds: 900,
            control_scope: 'computer',
            controllers: {},
            ...statusPatch?.authority,
          },
          permissions: {
            accessibility: 'granted',
            screen_recording: 'granted',
            gui_permissions_ready: true,
          },
          shell: {
            enabled: false,
            ready: false,
            pending: null,
            auto_approve_remaining_seconds: 0,
            auto_approve_until_revoked: false,
            active_request_id: null,
            handles: [],
            controllers: {},
          },
        };

  return {
    availability: options?.availability ?? 'available',
    helperRunning: options?.helperRunning ?? true,
    helperError: null,
    status,
    consent: options?.consent ?? {},
    permissions: {
      accessibility: 'granted',
      screen_recording: 'granted',
      gui_permissions_ready: true,
    },
    relaunchRequired: false,
  };
};

type FakeHudWindow = DesktopControlHudWindow & {
  emitter: EventEmitter;
  webContentsEmitter: EventEmitter;
  windowOpenHandler: ((details: { url: string }) => { action: 'deny' }) | undefined;
  showInactive: ReturnType<typeof vi.fn<DesktopControlHudWindow['showInactive']>>;
  hide: ReturnType<typeof vi.fn<DesktopControlHudWindow['hide']>>;
  destroy: ReturnType<typeof vi.fn<DesktopControlHudWindow['destroy']>>;
  setBounds: ReturnType<typeof vi.fn<DesktopControlHudWindow['setBounds']>>;
  setAlwaysOnTop: ReturnType<typeof vi.fn<DesktopControlHudWindow['setAlwaysOnTop']>>;
  setVisibleOnAllWorkspaces: ReturnType<
    typeof vi.fn<DesktopControlHudWindow['setVisibleOnAllWorkspaces']>
  >;
  loadURL: ReturnType<typeof vi.fn<DesktopControlHudWindow['loadURL']>>;
};

const makeFakeHudWindow = (): FakeHudWindow => {
  let visible = false;
  let destroyed = false;
  let windowOpenHandler: ((details: { url: string }) => { action: 'deny' }) | undefined;
  const emitter = new EventEmitter();
  const webContentsEmitter = new EventEmitter();

  return {
    emitter,
    webContentsEmitter,
    get windowOpenHandler() {
      return windowOpenHandler;
    },
    webContents: {
      setWindowOpenHandler: vi.fn((handler: (details: { url: string }) => { action: 'deny' }) => {
        windowOpenHandler = handler;
      }),
      on: (event, listener) => webContentsEmitter.on(event, listener),
    },
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    showInactive: vi.fn(() => {
      visible = true;
    }),
    hide: vi.fn(() => {
      visible = false;
    }),
    destroy: vi.fn(() => {
      destroyed = true;
      visible = false;
      emitter.emit('closed');
    }),
    setBounds: vi.fn<DesktopControlHudWindow['setBounds']>(),
    setAlwaysOnTop: vi.fn<DesktopControlHudWindow['setAlwaysOnTop']>(),
    setVisibleOnAllWorkspaces: vi.fn<DesktopControlHudWindow['setVisibleOnAllWorkspaces']>(),
    loadURL: vi.fn<DesktopControlHudWindow['loadURL']>(() => Promise.resolve()),
    on: (event, listener) => emitter.on(event, listener),
  };
};

const decodeDataUrlHtml = (url: string): string => {
  const prefix = 'data:text/html;charset=utf-8,';
  expect(url.startsWith(prefix)).toBe(true);
  return decodeURIComponent(url.slice(prefix.length));
};

afterEach(() => {
  vi.clearAllMocks();
});

describe('deriveDesktopControlHudState', () => {
  it('stays hidden when desktop access is unavailable, disconnected, disabled, idle, or observe_only', () => {
    const hiddenCases: DesktopAccessSnapshot[] = [
      makeSnapshot({ availability: 'helper_missing' }),
      makeSnapshot({ availability: 'unsupported_platform' }),
      makeSnapshot({ helperRunning: false }),
      makeSnapshot({ status: null }),
      makeSnapshot({ status: { config: { enabled: false } } }),
      makeSnapshot({ status: { bridge: { state: 'stopped' } } }),
      makeSnapshot({
        status: { bridge: { state: 'observe_only' }, authority: { control_available: false } },
      }),
      makeSnapshot({
        status: { bridge: { state: 'observe_only' }, authority: { control_available: true } },
        consent: { ctrl1: { mode: 'full', grantedAt: 1 } },
      }),
      makeSnapshot({ status: { bridge: { state: 'stopping' } } }),
      makeSnapshot({ status: { bridge: { state: 'faulted' } } }),
      makeSnapshot({
        status: {
          bridge: { state: 'control' },
          authority: { control_available: false, lease_remaining_seconds: 0, controllers: {} },
        },
      }),
    ];

    for (const snapshot of hiddenCases) {
      expect(deriveDesktopControlHudState(snapshot, { platform: 'darwin' })).toEqual({
        visible: false,
        label: '',
        stopHint: '',
      });
    }
  });

  it('returns computer-scope labels and platform shortcut hints for macOS and Linux when control is active', () => {
    const active = makeSnapshot({
      status: {
        bridge: { state: 'control' },
        authority: {
          control_available: true,
          lease_remaining_seconds: 0,
          control_scope: 'computer',
        },
      },
    });

    expect(deriveDesktopControlHudState(active, { platform: 'darwin' })).toEqual({
      visible: true,
      label: 'MindRoom is controlling your Mac',
      stopHint: '⌘⇧Esc to stop',
    });
    expect(deriveDesktopControlHudState(active, { platform: 'linux' })).toEqual({
      visible: true,
      label: 'MindRoom is controlling this computer',
      stopHint: 'Ctrl+Shift+Esc to stop',
    });
  });

  it('uses single-app label for saved_apps scope with one allowlisted app and falls back for multi-app or computer scope', () => {
    const safariSnapshot = makeSnapshot({
      status: {
        config: { allowed_app_ids: ['com.apple.Safari'] },
        authority: { control_available: true, control_scope: 'saved_apps' },
      },
    });
    expect(deriveDesktopControlHudState(safariSnapshot, { platform: 'darwin' })).toEqual({
      visible: true,
      label: 'MindRoom is controlling Safari',
      stopHint: '⌘⇧Esc to stop',
    });

    const firefoxSnapshot = makeSnapshot({
      status: {
        config: { allowed_app_ids: ['org.mozilla.firefox'] },
        authority: { control_available: true, control_scope: 'saved_apps' },
      },
    });
    expect(deriveDesktopControlHudState(firefoxSnapshot, { platform: 'linux' })).toEqual({
      visible: true,
      label: 'MindRoom is controlling Firefox',
      stopHint: 'Ctrl+Shift+Esc to stop',
    });

    const mappedAppSnapshot = makeSnapshot({
      status: {
        config: { allowed_app_ids: ['com.tinyspeck.slackmacgap'] },
        authority: {
          control_available: false,
          control_scope: 'saved_apps',
          controllers: {
            ctrl1: {
              control_available: true,
              lease_remaining_seconds: 600,
              control_scope: 'saved_apps',
            },
          },
        },
      },
    });
    expect(
      deriveDesktopControlHudState(mappedAppSnapshot, {
        platform: 'darwin',
        appNamesById: { 'com.tinyspeck.slackmacgap': 'Slack' },
      })
    ).toEqual({
      visible: true,
      label: 'MindRoom is controlling Slack',
      stopHint: '⌘⇧Esc to stop',
    });

    const multiAppSnapshot = makeSnapshot({
      status: {
        config: { allowed_app_ids: ['com.apple.Safari', 'com.apple.Notes'] },
        authority: { control_available: true, control_scope: 'saved_apps' },
      },
    });
    expect(deriveDesktopControlHudState(multiAppSnapshot, { platform: 'darwin' }).label).toBe(
      'MindRoom is controlling your Mac'
    );

    const computerWithSingleApp = makeSnapshot({
      status: {
        config: { allowed_app_ids: ['com.apple.Safari'] },
        authority: { control_available: true, control_scope: 'computer' },
      },
    });
    expect(deriveDesktopControlHudState(computerWithSingleApp, { platform: 'darwin' }).label).toBe(
      'MindRoom is controlling your Mac'
    );
  });
});

describe('buildDesktopControlHudHtml', () => {
  it('enforces strict CSP, escapes label text, omits hint when empty, and links Stop to HUD_STOP_URL', () => {
    const htmlWithHint = buildDesktopControlHudHtml(
      'MindRoom is controlling <App & "Test">',
      '⌘⇧Esc to stop'
    );
    expect(htmlWithHint).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${HUD_CSP}">`
    );
    expect(htmlWithHint).not.toContain('<script');
    expect(htmlWithHint).toContain('MindRoom is controlling &lt;App &amp; &quot;Test&quot;&gt;');
    expect(htmlWithHint).toContain('⌘⇧Esc to stop');
    expect(htmlWithHint).toContain(`href="${HUD_STOP_URL}"`);

    const htmlWithoutHint = buildDesktopControlHudHtml('MindRoom is controlling Safari', '');
    expect(htmlWithoutHint).not.toContain('to stop');
    expect(htmlWithoutHint).not.toContain('class="hint"');
    expect(htmlWithoutHint).toContain(`href="${HUD_STOP_URL}"`);
  });
});

describe('createDesktopControlHud', () => {
  const workArea: DesktopControlHudBounds = { x: 0, y: 25, width: 1440, height: 875 };

  it('creates a hardened floating window and registers the stop shortcut only while control is active, then hides and unregisters on revoke', () => {
    let capturedOptions: Electron.BrowserWindowConstructorOptions | undefined;
    const fakeWin = makeFakeHudWindow();
    const createWindow = vi.fn((opts: Electron.BrowserWindowConstructorOptions) => {
      capturedOptions = opts;
      return fakeWin;
    });
    const registerStopShortcut = vi.fn(() => true);
    const unregisterStopShortcut = vi.fn();
    const onStop = vi.fn();

    const hud = createDesktopControlHud({
      onStop,
      platform: 'darwin',
      createWindow,
      registerStopShortcut,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => workArea,
    });

    // Observe-only and stopped states do not create a window or claim the global stop shortcut.
    hud.update(makeSnapshot({ status: { bridge: { state: 'stopped' } } }));
    hud.update(
      makeSnapshot({
        status: { bridge: { state: 'observe_only' }, authority: { control_available: false } },
      })
    );
    expect(createWindow).not.toHaveBeenCalled();
    expect(registerStopShortcut).not.toHaveBeenCalled();
    expect(hud.isVisible()).toBe(false);

    // Transition to active control creates hardened top-center pill and registers shortcut once.
    const active = makeSnapshot({
      status: {
        config: { allowed_app_ids: ['com.apple.Safari'] },
        authority: { control_available: true, control_scope: 'saved_apps' },
      },
    });
    hud.update(active);
    hud.update(active);

    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).not.toHaveBeenCalled();
    expect(fakeWin.showInactive).toHaveBeenCalledTimes(1);
    expect(fakeWin.loadURL).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(true);

    // Security and floating window assertions.
    expect(capturedOptions).toMatchObject({
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: true,
      alwaysOnTop: true,
      show: false,
      type: 'panel',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    });
    expect(capturedOptions?.webPreferences?.preload).toBeUndefined();
    expect(capturedOptions?.y).toBe(workArea.y + 10);
    expect(capturedOptions?.x).toBe(
      Math.round(workArea.x + (workArea.width - (capturedOptions?.width ?? 0)) / 2)
    );
    expect(fakeWin.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating');
    expect(fakeWin.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });

    const loadedHtml = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[0]?.[0] as string);
    expect(loadedHtml).toContain('MindRoom is controlling Safari');
    expect(loadedHtml).toContain('⌘⇧Esc to stop');

    // Updating the active target refreshes label and bounds without re-registering the shortcut.
    hud.update(makeSnapshot());
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(fakeWin.setBounds).toHaveBeenCalledTimes(1);
    expect(fakeWin.loadURL).toHaveBeenCalledTimes(2);
    const updatedHtml = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[1]?.[0] as string);
    expect(updatedHtml).toContain('MindRoom is controlling your Mac');

    // Revoking control hides the window and unregisters the shortcut immediately.
    hud.update(
      makeSnapshot({
        status: { bridge: { state: 'observe_only' }, authority: { control_available: false } },
      })
    );
    expect(hud.isVisible()).toBe(false);
    expect(fakeWin.hide).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
  });

  it('invokes onStop and immediately unregisters the stop shortcut when triggered or Stop is clicked', () => {
    const fakeWin = makeFakeHudWindow();
    let registeredCb: (() => void) | undefined;
    const registerStopShortcut = vi.fn((cb: () => void) => {
      registeredCb = cb;
      return true;
    });
    const unregisterStopShortcut = vi.fn();
    const onStop = vi.fn();

    const hud = createDesktopControlHud({
      onStop,
      platform: 'linux',
      createWindow: () => fakeWin,
      registerStopShortcut,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    });

    const active = makeSnapshot();
    hud.update(active);
    expect(fakeWin.setAlwaysOnTop).toHaveBeenCalledWith(true);
    const linuxHtml = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[0]?.[0] as string);
    expect(linuxHtml).toContain('MindRoom is controlling this computer');
    expect(linuxHtml).toContain('Ctrl+Shift+Esc to stop');

    // Pressing the stop shortcut stops immediately and releases the global shortcut.
    registeredCb?.();
    registeredCb?.();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    expect(fakeWin.hide).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(false);

    // A later control lease re-shows the HUD and re-registers the stop shortcut.
    hud.update(active);
    expect(registerStopShortcut).toHaveBeenCalledTimes(2);
    expect(hud.isVisible()).toBe(true);

    // Non-stop navigations are blocked without calling onStop.
    const otherNav = { preventDefault: vi.fn() };
    fakeWin.webContentsEmitter.emit('will-navigate', otherNav, 'https://example.com/');
    expect(otherNav.preventDefault).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);

    // Popup attempts are denied without invoking onStop.
    expect(fakeWin.windowOpenHandler?.({ url: 'https://example.com/' })).toEqual({
      action: 'deny',
    });
    expect(onStop).toHaveBeenCalledTimes(1);

    // Clicking the Stop button triggers onStop and unregisters the shortcut immediately.
    const stopNav = { preventDefault: vi.fn() };
    fakeWin.webContentsEmitter.emit('will-navigate', stopNav, HUD_STOP_URL);
    expect(stopNav.preventDefault).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(2);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(2);
    expect(hud.isVisible()).toBe(false);
  });

  it('degrades cleanly when registerStopShortcut returns false, omitting shortcut hint while keeping Stop working', () => {
    const fakeWin = makeFakeHudWindow();
    const registerStopShortcut = vi.fn(() => false);
    const unregisterStopShortcut = vi.fn();
    const onStop = vi.fn();

    const hud = createDesktopControlHud({
      onStop,
      platform: 'darwin',
      createWindow: () => fakeWin,
      registerStopShortcut,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => workArea,
    });

    hud.update(makeSnapshot());
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(fakeWin.showInactive).toHaveBeenCalledTimes(1);

    const html = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[0]?.[0] as string);
    expect(html).toContain('MindRoom is controlling your Mac');
    expect(html).not.toContain('⌘⇧Esc to stop');
    expect(html).toContain(`href="${HUD_STOP_URL}"`);

    const stopNav = { preventDefault: vi.fn() };
    fakeWin.webContentsEmitter.emit('will-navigate', stopNav, HUD_STOP_URL);
    expect(stopNav.preventDefault).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).not.toHaveBeenCalled();
  });

  it('logs and swallows window creation failures while releasing the stop shortcut', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unregisterStopShortcut = vi.fn();
    const hud = createDesktopControlHud({
      onStop: vi.fn(),
      platform: 'linux',
      createWindow: () => {
        throw new Error('display unavailable');
      },
      registerStopShortcut: () => true,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => workArea,
    });

    expect(() => hud.update(makeSnapshot())).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      '[desktop control HUD] Could not display:',
      expect.any(Error)
    );
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(false);
    warn.mockRestore();
  });

  it('destroys the window and guarantees unregisterStopShortcut on dispose even if destroy throws', () => {
    const fakeWin = makeFakeHudWindow();
    fakeWin.destroy.mockImplementation(() => {
      throw new Error('window already gone');
    });
    const unregisterStopShortcut = vi.fn();

    const hud = createDesktopControlHud({
      onStop: vi.fn(),
      platform: 'darwin',
      createWindow: () => fakeWin,
      registerStopShortcut: () => true,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => workArea,
    });

    hud.update(makeSnapshot());
    expect(() => hud.dispose()).toThrow('window already gone');
    expect(fakeWin.destroy).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(false);

    // Further updates or dispose calls after disposal are safe no-ops.
    hud.update(makeSnapshot());
    hud.dispose();
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
  });

  it('registers and unregisters CommandOrControl+Shift+Escape via Electron globalShortcut by default', () => {
    const fakeWin = makeFakeHudWindow();
    electronMocks.BrowserWindow.mockImplementation(function () {
      return fakeWin;
    });
    const onStop = vi.fn();

    const hud = createDesktopControlHud({ onStop, platform: 'darwin' });
    hud.update(makeSnapshot());

    expect(electronMocks.BrowserWindow).toHaveBeenCalledTimes(1);
    expect(electronMocks.screen.getPrimaryDisplay).toHaveBeenCalledTimes(1);
    expect(electronMocks.globalShortcut.register).toHaveBeenCalledWith(
      HUD_STOP_ACCELERATOR,
      expect.any(Function)
    );
    expect(HUD_STOP_ACCELERATOR).toBe('CommandOrControl+Shift+Escape');

    hud.dispose();
    expect(fakeWin.destroy).toHaveBeenCalledTimes(1);
    expect(electronMocks.globalShortcut.unregister).toHaveBeenCalledWith(HUD_STOP_ACCELERATOR);
  });
});
