import { BrowserWindow, globalShortcut, ipcMain, screen } from 'electron';
import type {
  DesktopAccessActiveAction,
  DesktopAccessSnapshot,
} from '../../src/app/lib/desktopBridge';

export const HUD_STOP_URL = 'https://stop.mindroom-hud.invalid/';
export const HUD_TOGGLE_COLLAPSE_URL = 'https://toggle.mindroom-hud.invalid/';
export const HUD_STOP_ACCELERATOR = 'CommandOrControl+Shift+Escape';
export const HUD_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'";
export const HUD_DEFAULT_LINGER_MS = 1500;

const PRIMARY_SCREEN = 'primary-screen';
const HIDDEN_STATE = { visible: false, label: '', stopHint: '' } as const;
const shadowPadding = (platform: NodeJS.Platform) =>
  platform === 'darwin'
    ? { top: 8, right: 12, bottom: 14, left: 12 }
    : { top: 0, right: 0, bottom: 0, left: 0 };
const EXPANDED_SIZE = { width: 280, height: 34 }; // Hidden until measured by the preload.
const COLLAPSED_SIZE = { width: 90, height: 30 };
const TOP_OFFSET = 18;
const MAX_APP_LENGTH = 40;
const LABEL_PREFIX = 'Controlling ';

export type DesktopControlHudState = { visible: boolean; label: string; stopHint: string };
export type DesktopControlHudBounds = Electron.Rectangle;
export type DesktopControlHudTimer = ReturnType<typeof globalThis.setTimeout> | number;

export type DesktopControlHudWindow = {
  readonly webContents: {
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
    on(
      event: 'will-navigate',
      listener: (event: { preventDefault(): void; url?: string }, url: string) => void
    ): unknown;
  };
  isDestroyed(): boolean;
  isVisible(): boolean;
  showInactive(): void;
  hide(): void;
  destroy(): void;
  getBounds(): DesktopControlHudBounds;
  setBounds(bounds: DesktopControlHudBounds): void;
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void;
  setAlwaysOnTop(flag: boolean, level?: 'floating'): void;
  setVisibleOnAllWorkspaces(
    visible: boolean,
    options?: Electron.VisibleOnAllWorkspacesOptions
  ): void;
  loadURL(url: string): Promise<void> | void;
  on(event: 'closed', listener: () => void): unknown;
};

type HudIpcListener = (event: Electron.IpcMainEvent, payload: unknown) => void;

export type DesktopControlHudOptions = {
  onStop: () => void;
  platform?: NodeJS.Platform;
  enabled?: boolean;
  lingerMs?: number;
  appNamesById?: Readonly<Record<string, string>>;
  createWindow?: (options: Electron.BrowserWindowConstructorOptions) => DesktopControlHudWindow;
  registerStopShortcut?: (callback: () => void) => boolean;
  unregisterStopShortcut?: () => void;
  getPrimaryDisplayWorkArea?: () => DesktopControlHudBounds;
  getDisplayWorkAreaForPoint?: (point: Electron.Point) => DesktopControlHudBounds;
  ipcMain?: {
    on(channel: string, listener: HudIpcListener): void;
    removeListener(channel: string, listener: HudIpcListener): void;
  };
  preload?: string;
  setTimeout?: (callback: () => void, ms: number) => DesktopControlHudTimer;
  clearTimeout?: (handle: DesktopControlHudTimer) => void;
};

export type DesktopControlHudHandle = {
  update(snapshot: DesktopAccessSnapshot): void;
  dispose(): void;
  isVisible(): boolean;
};

const HTML_ESCAPE: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (ch) => HTML_ESCAPE[ch] ?? ch);

const clampName = (name: string): string =>
  name.length > MAX_APP_LENGTH ? `${name.slice(0, MAX_APP_LENGTH - 3).trimEnd()}...` : name;

const formatAppTargetName = (
  appId: string,
  appNamesById?: Readonly<Record<string, string>>
): string | undefined => {
  const trimmed = appId.trim();
  if (!trimmed || trimmed === PRIMARY_SCREEN) return undefined;
  const known = appNamesById?.[trimmed]?.trim();
  if (known) return clampName(known);
  const withoutExt = (trimmed.split(/[/\\]/).pop() ?? trimmed).replace(/\.app$/i, '');
  const segment = withoutExt.includes('.')
    ? withoutExt.split('.').filter(Boolean).pop()
    : withoutExt;
  const cleaned = segment?.trim() ?? '';
  if (!cleaned) return undefined;
  const display = /^[a-z][a-z0-9-]*$/.test(cleaned)
    ? `${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}`
    : cleaned;
  return clampName(display);
};

const stopHintForPlatform = (platform: NodeJS.Platform): string =>
  platform === 'darwin' ? '⌘⇧Esc' : 'Ctrl+Shift+Esc';

const hasActiveControlAuthority = (snapshot: DesktopAccessSnapshot): boolean => {
  const status = snapshot.status;
  if (
    snapshot.availability !== 'available' ||
    !snapshot.helperRunning ||
    !status?.config.enabled ||
    status.bridge.state !== 'control'
  ) {
    return false;
  }
  if (status.authority.control_available) return true;
  return Object.values(status.authority.controllers).some((entry) => entry.control_available);
};

const hasActiveAction = (
  activeAction: DesktopAccessActiveAction | null | undefined
): activeAction is DesktopAccessActiveAction => {
  if (activeAction === null || activeAction === undefined) return false;
  if (typeof activeAction === 'string') return activeAction.trim().length > 0;
  return typeof activeAction === 'object' && !Array.isArray(activeAction);
};

const extractActiveActionTarget = (
  activeAction: DesktopAccessActiveAction,
  appNamesById?: Readonly<Record<string, string>>
): string | undefined => {
  if (typeof activeAction !== 'object') return undefined;
  const label = typeof activeAction.label === 'string' ? activeAction.label.trim() : '';
  if (label && label !== PRIMARY_SCREEN) return clampName(label);
  const appId = typeof activeAction.app_id === 'string' ? activeAction.app_id : '';
  return appId ? formatAppTargetName(appId, appNamesById) : undefined;
};

export const deriveDesktopControlHudState = (
  snapshot: DesktopAccessSnapshot,
  options?: { platform?: NodeJS.Platform; appNamesById?: Readonly<Record<string, string>> }
): DesktopControlHudState => {
  const status = snapshot.status;
  if (!status || !hasActiveControlAuthority(snapshot)) {
    return { ...HIDDEN_STATE };
  }
  const activeAction = status.bridge.active_action;
  if (!hasActiveAction(activeAction)) {
    return { ...HIDDEN_STATE };
  }
  const platform = options?.platform ?? process.platform;
  const activeControllers = Object.values(status.authority.controllers).filter(
    (entry) => entry.control_available
  );
  const isComputerScope =
    activeControllers.length > 0
      ? activeControllers.some((entry) => entry.control_scope === 'computer')
      : status.authority.control_scope === 'computer';
  const allowedApps = [
    ...new Set(status.config.allowed_app_ids.map((id) => id.trim()).filter(Boolean)),
  ];
  const singleAppId =
    !isComputerScope && allowedApps.length === 1 && allowedApps[0] !== PRIMARY_SCREEN
      ? allowedApps[0]
      : undefined;
  const target =
    extractActiveActionTarget(activeAction, options?.appNamesById) ??
    (singleAppId ? formatAppTargetName(singleAppId, options?.appNamesById) : undefined) ??
    (platform === 'darwin' ? 'your Mac' : 'this computer');
  return {
    visible: true,
    label: `${LABEL_PREFIX}${target}`,
    stopHint: stopHintForPlatform(platform),
  };
};

// Small-size rendition of the frame, mirrored wings and cube faces in the illuminated M artwork.
const WING = `<path fill="url(#wing)" d="M189 233 311 157 495.6943 275.1646 375.8232 349.8894Z M189 233 288 295V638L189 575Z M288 297 405 365V578L288 638Z M189 604 287.5 660V785L189 729Z M287.5 660 405 583V709L287.5 785Z"/><path fill="#153f5a" opacity=".44" d="M189 233 288 295V638L189 575Z M189 604 287.5 660V785L189 729Z"/>`;
const BRAND = `<span class="brand" aria-hidden="true"><svg class="mr-mark" viewBox="152 112 720 720" aria-hidden="true">
<defs><linearGradient id="wing" x2="0" y2="1"><stop stop-color="#8ae6de"/><stop offset=".48" stop-color="#2c8aa3"/><stop offset="1" stop-color="#0f3c5c"/></linearGradient>
<linearGradient id="gold" x2="0" y2="1"><stop stop-color="#fff8c9"/><stop offset=".5" stop-color="#f5bc54"/><stop offset="1" stop-color="#b46a1e"/></linearGradient></defs>
<path fill="#0d314c" fill-rule="evenodd" d="M168.5 222.5 311.5 134.5 512 264.5 712.5 134.5 855.5 222.5V741.5L735.5 809.5 599.5 719.5V589.5L512 643.5 424.5 589.5V719.5L288.5 809.5 168.5 741.5Z M512 268.78 662.92 362.86V544.16L512 639.22 361.08 544.16V362.86Z"/>
${WING}<g transform="translate(1024 0) scale(-1 1)">${WING}</g>
<g class="mr-cube"><path fill="#704722" d="M358 361 512 265 666 361V546L512 643 358 546Z"/>
<path fill="url(#gold)" d="M404 364 512 298 620 364 512 432Z M382.5 403 487 470V598L382.5 533Z M641.5 403 537 470V598L641.5 533Z"/></g>
</svg><span class="rec-dot"></span></span>`;
const icon = (geometry: string) => `<svg viewBox="0 0 16 16" aria-hidden="true">${geometry}</svg>`;
const toggleButton = (collapsed: boolean) => {
  const action = collapsed ? 'Expand' : 'Minimize';
  const path = collapsed ? 'M9 3h4v4m0-4L9 7M7 13H3V9m0 4 4-4' : 'M4 8h8';
  return `<a class="icon-btn" href="${HUD_TOGGLE_COLLAPSE_URL}" role="button" draggable="false" aria-label="${action} control pill" title="${action}">${icon(`<path d="${path}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`)}</a>`;
};

const HUD_STYLES = `
*{box-sizing:border-box}
html,body{margin:0;background:transparent;overflow:hidden}
body{user-select:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
.pill{--surface:#202329;--muted:#c1c9d5;display:flex;width:max-content;height:34px;align-items:center;gap:6px;padding:0 5px 0 8px;border-radius:999px;background:var(--surface);color:#f8fafc;border:1px solid #ffffff26;box-shadow:0 4px 12px #0005,0 1px 2px #0003;cursor:grab;touch-action:none}
.pill.collapsed{height:30px;padding:0 7px}
.pill.dragging,.pill.dragging a{cursor:grabbing}
.brand{position:relative;width:18px;height:18px}.mr-mark{display:block;width:100%;height:100%;overflow:visible}
.mr-cube{animation:hum 5.6s ease-in-out infinite}
.rec-dot{position:absolute;width:6.5px;height:6.5px;right:-2px;bottom:-2px;background:#ef4444;border:1.5px solid var(--surface);border-radius:50%;animation:breathe 3.8s ease-in-out infinite}
.grip{width:8px;height:12px;color:var(--muted);opacity:.68}
.label{max-width:320px;font-size:12.5px;font-weight:550;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hint,.sep{color:var(--muted);font-size:11px;white-space:nowrap}
a{display:inline-flex;align-items:center;justify-content:center;flex:none;height:22px;border-radius:999px;color:inherit;text-decoration:none;cursor:pointer}
a svg{width:14px;height:14px}.icon-btn,.stop-mini{width:22px}
.icon-btn:hover{background:#7f8fa22e}.icon-btn:active{background:#7f8fa24d}
.stop,.stop-mini{background:#b91c1c;color:#fff}.stop{padding:0 10px;font-size:12px;font-weight:650}
.stop:hover,.stop-mini:hover{background:#c92222}.stop:active,.stop-mini:active{background:#991b1b}
@keyframes hum{0%,100%{filter:brightness(1) drop-shadow(0 0 10px rgba(255,220,120,.2))}50%{filter:brightness(1.13) drop-shadow(0 0 24px rgba(255,226,140,.52))}}
@keyframes breathe{0%,100%{opacity:.96;box-shadow:0 0 4px rgba(239,68,68,.45)}50%{opacity:.64;box-shadow:0 0 2px rgba(239,68,68,.2)}}
@media (prefers-color-scheme: light){.pill{--surface:#f8fafc;--muted:#475569;color:#172033;border-color:#0f172a26;box-shadow:0 4px 12px #0f172a24,0 1px 2px #0f172a14}}
@media (prefers-reduced-motion: reduce){.mr-cube,.rec-dot{animation:none}}
`;

export const buildDesktopControlHudHtml = (
  label: string,
  stopHint: string,
  collapsed = false,
  platform = process.platform
): string => {
  const a11yLabel = `MindRoom is controlling ${escapeHtml(label.slice(LABEL_PREFIX.length))}`;
  const shortcut = escapeHtml(stopHint);
  const hint = shortcut
    ? `<span class="sep" aria-hidden="true">·</span><span class="hint">${shortcut}</span>`
    : '';
  const stop = `href="${HUD_STOP_URL}" role="button" draggable="false"`;
  const controls = collapsed
    ? `${BRAND}<a class="stop-mini" ${stop} aria-label="Stop MindRoom control" title="Stop${shortcut ? ` (${shortcut})` : ''}">${icon('<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/>')}</a>${toggleButton(true)}`
    : `<svg class="grip" viewBox="0 0 8 12" fill="currentColor" aria-hidden="true"><path d="M2 2h1v1H2zm3 0h1v1H5zM2 5.5h1v1H2zm3 0h1v1H5zM2 9h1v1H2zm3 0h1v1H5z"/></svg>${BRAND}<span class="label">${escapeHtml(label)}</span>${hint}${toggleButton(false)}<a class="stop" ${stop}>Stop</a>`;
  const title = collapsed ? ` title="${a11yLabel}${shortcut ? ` · ${shortcut}` : ''}"` : '';
  const padding = Object.values(shadowPadding(platform))
    .map((px) => `${px}px`)
    .join(' ');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${HUD_CSP}"><style>${HUD_STYLES}body{padding:${padding}}</style></head><body><div class="pill${collapsed ? ' collapsed' : ''}" role="status" aria-live="polite" aria-label="${a11yLabel}"${title}>${controls}</div></body></html>`;
};

const centerOf = (rect: DesktopControlHudBounds): Electron.Point => ({
  x: Math.round(rect.x + rect.width / 2),
  y: Math.round(rect.y + rect.height / 2),
});
const clamp = (value: number, start: number, end: number) =>
  Math.max(start, Math.min(end, Math.round(value)));
const isCoordinate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000;

const boundsKeyOf = (b: DesktopControlHudBounds): string => `${b.x},${b.y},${b.width},${b.height}`;

export const createDesktopControlHud = ({
  onStop,
  platform = process.platform,
  enabled = true,
  lingerMs = HUD_DEFAULT_LINGER_MS,
  appNamesById,
  createWindow = (opts) => new BrowserWindow(opts),
  registerStopShortcut = (cb) => globalShortcut.register(HUD_STOP_ACCELERATOR, cb),
  unregisterStopShortcut = () => globalShortcut.unregister(HUD_STOP_ACCELERATOR),
  getPrimaryDisplayWorkArea = () => screen.getPrimaryDisplay().workArea,
  getDisplayWorkAreaForPoint = (point) => screen.getDisplayNearestPoint(point).workArea,
  ipcMain: ipc = ipcMain,
  preload,
  setTimeout: scheduleTimeout = (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: cancelTimeout = (handle) => globalThis.clearTimeout(handle),
}: DesktopControlHudOptions): DesktopControlHudHandle => {
  const effectiveLingerMs = Number.isFinite(lingerMs) && lingerMs > 0 ? lingerMs : 0;
  const pad = shadowPadding(platform);
  let win: DesktopControlHudWindow | undefined;
  let collapsed = false;
  let expandedSize = EXPANDED_SIZE;
  let pillSize = EXPANDED_SIZE;
  let customPillRect: (Electron.Point & { anchor: number }) | undefined;
  let dragOriginBounds: DesktopControlHudBounds | undefined;
  let pointerInside = false;
  let interactive: boolean | undefined;
  let renderState: DesktopControlHudState = HIDDEN_STATE;
  let visible = false;
  let shortcutRegistered = false;
  let disposed = false;
  let lastRenderKey = '';
  let lastBoundsKey = '';
  let lingerTimer: DesktopControlHudTimer | undefined;
  let lingerExpired = false;
  const removeIpcListeners: (() => void)[] = [];

  const getWindow = () => (win && !win.isDestroyed() ? win : undefined);
  const resetWindowState = (): void => {
    win = undefined;
    lastRenderKey = '';
    lastBoundsKey = '';
    interactive = undefined;
  };

  const clearLingerTimer = (): void => {
    lingerExpired = false;
    if (lingerTimer === undefined) return;
    const handle = lingerTimer;
    lingerTimer = undefined;
    try {
      cancelTimeout(handle);
    } catch {
      // Ignore timer teardown errors during cleanup.
    }
  };

  const releaseStopShortcut = (): void => {
    if (!shortcutRegistered) return;
    shortcutRegistered = false;
    try {
      unregisterStopShortcut();
    } catch {
      // Ignore shortcut teardown errors during quit or headless cleanup.
    }
  };

  const setInteractive = (panel: DesktopControlHudWindow, next: boolean): void => {
    if (platform !== 'darwin' || next === interactive) return;
    interactive = next;
    if (next) panel.setIgnoreMouseEvents(false);
    else panel.setIgnoreMouseEvents(true, { forward: true });
  };

  const hideAndRelease = (): void => {
    clearLingerTimer();
    visible = false;
    releaseStopShortcut();
    const panel = getWindow();
    if (panel?.isVisible()) panel.hide();
    if (panel) setInteractive(panel, false);
    dragOriginBounds = undefined;
    pointerInside = false;
    lastRenderKey = '';
  };

  const scheduleLingerHide = (): void => {
    if (lingerTimer !== undefined || lingerExpired) return;
    const expire = () => {
      if (dragOriginBounds) lingerExpired = true;
      else hideAndRelease();
    };
    if (effectiveLingerMs <= 0) {
      expire();
      return;
    }
    let firedSynchronously = false;
    let scheduled = false;
    const timerHandle = scheduleTimeout(() => {
      if (!scheduled) {
        firedSynchronously = true;
      } else if (lingerTimer !== timerHandle) {
        return;
      }
      lingerTimer = undefined;
      if (!disposed && visible) expire();
    }, effectiveLingerMs);
    scheduled = true;
    if (!firedSynchronously) {
      lingerTimer = timerHandle;
    }
  };

  const handleStopTrigger = (): void => {
    if (disposed || !visible) return;
    collapsed = false;
    hideAndRelease();
    onStop();
  };

  const placePill = (rect: DesktopControlHudBounds, area: DesktopControlHudBounds) => {
    const x = clamp(rect.x, area.x, area.x + area.width - rect.width);
    const y = clamp(rect.y, area.y, area.y + area.height - rect.height);
    if (customPillRect) customPillRect = { x, y, anchor: customPillRect.anchor };
    const bounds = {
      x: x - pad.left,
      y: y - pad.top,
      width: rect.width + pad.left + pad.right,
      height: rect.height + pad.top + pad.bottom,
    };
    const key = boundsKeyOf(bounds);
    const panel = getWindow();
    if (panel && key !== lastBoundsKey) {
      panel.setBounds(bounds);
      lastBoundsKey = key;
    }
    return bounds;
  };

  const resizePill = (size: Electron.Size): DesktopControlHudBounds => {
    const area = customPillRect
      ? getDisplayWorkAreaForPoint(centerOf({ ...customPillRect, ...pillSize }))
      : getPrimaryDisplayWorkArea();
    const x = customPillRect
      ? customPillRect.x + (pillSize.width - size.width) * customPillRect.anchor
      : area.x + (area.width - size.width) / 2;
    const y = customPillRect?.y ?? area.y + TOP_OFFSET;
    pillSize = size;
    return placePill({ x, y, ...size }, area);
  };

  const render = (panel: DesktopControlHudWindow): void => {
    // Do not replace the document that owns pointer capture during a drag.
    if (dragOriginBounds) return;
    const { label, stopHint } = renderState;
    const key = `${label}\0${stopHint}\0${collapsed}`;
    if (key === lastRenderKey) return;
    lastRenderKey = key;
    pointerInside = false;
    setInteractive(panel, false);
    const html = buildDesktopControlHudHtml(label, stopHint, collapsed, platform);
    void Promise.resolve(
      panel.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    ).catch(() => undefined);
  };

  const ensureWindow = (bounds: DesktopControlHudBounds): DesktopControlHudWindow => {
    const existing = getWindow();
    if (existing) return existing;
    const panel = createWindow({
      ...bounds,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      acceptFirstMouse: true,
      show: false,
      ...(platform === 'darwin' ? { type: 'panel' as const, roundedCorners: false } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        ...(preload ? { preload } : {}),
      },
    });
    win = panel;
    lastRenderKey = '';
    lastBoundsKey = boundsKeyOf(bounds);

    interactive = undefined;
    setInteractive(panel, false);
    if (platform === 'darwin') panel.setAlwaysOnTop(true, 'floating');
    else panel.setAlwaysOnTop(true);
    panel.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });

    const handleNavigation = (url: string): void => {
      if (!visible || getWindow() !== panel) return;
      if (url === HUD_STOP_URL) handleStopTrigger();
      if (url === HUD_TOGGLE_COLLAPSE_URL && !dragOriginBounds) {
        collapsed = !collapsed;
        resizePill(collapsed ? COLLAPSED_SIZE : expandedSize);
        render(panel);
      }
    };
    panel.webContents.setWindowOpenHandler(({ url }) => {
      handleNavigation(url);
      return { action: 'deny' };
    });
    panel.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      handleNavigation(typeof url === 'string' ? url : (event.url ?? ''));
    });
    panel.on('closed', () => {
      if (win !== panel) return;
      resetWindowState();
      if (visible || lingerTimer !== undefined) hideAndRelease();
    });
    return panel;
  };

  const update = (snapshot: DesktopAccessSnapshot): void => {
    if (!enabled || disposed) return;
    const next = deriveDesktopControlHudState(snapshot, { platform, appNamesById });
    if (!next.visible) {
      const hasAuthority = hasActiveControlAuthority(snapshot);
      if (!hasAuthority) collapsed = false;
      if (visible && hasAuthority) scheduleLingerHide();
      else hideAndRelease();
      return;
    }
    clearLingerTimer();
    const wasVisible = visible;
    if (!wasVisible) {
      try {
        shortcutRegistered = registerStopShortcut(handleStopTrigger);
      } catch {
        shortcutRegistered = false;
      }
      visible = true;
    }
    renderState = { ...next, stopHint: shortcutRegistered ? next.stopHint : '' };
    try {
      let panel = getWindow();
      if (!wasVisible || !panel)
        panel = ensureWindow(resizePill(collapsed ? COLLAPSED_SIZE : expandedSize));
      render(panel);
      // Do not show the bootstrap rectangle before the preload reports its actual size.
      if (!preload && !panel.isVisible()) panel.showInactive();
    } catch (error) {
      console.warn('[desktop control HUD] Could not display:', error);
      hideAndRelease();
    }
  };

  const listen = (
    channel: string,
    handle: (panel: DesktopControlHudWindow, payload: unknown) => void
  ): void => {
    if (!enabled) return;
    const listener: HudIpcListener = (event, payload) => {
      const panel = getWindow();
      if (visible && panel && event.sender === panel.webContents) handle(panel, payload);
    };
    ipc.on(`desktop-hud:${channel}`, listener);
    removeIpcListeners.push(() => {
      ipc.removeListener(`desktop-hud:${channel}`, listener);
    });
  };
  listen('interactive', (panel, value) => {
    if (typeof value !== 'boolean') return;
    pointerInside = value;
    setInteractive(panel, pointerInside || Boolean(dragOriginBounds));
  });
  listen('size', (panel, value) => {
    if (!value || typeof value !== 'object') return;
    const { width, height } = value as Partial<Electron.Size>;
    if (
      !isCoordinate(width) ||
      !Number.isInteger(width) ||
      width <= 0 ||
      width > 640 ||
      height !== (collapsed ? COLLAPSED_SIZE.height : EXPANDED_SIZE.height)
    )
      return;
    const size = { width, height };
    if (!collapsed) expandedSize = size;
    if (size.width !== pillSize.width || size.height !== pillSize.height) resizePill(size);
    if (!panel.isVisible()) panel.showInactive();
  });
  listen('drag-start', (panel, value) => {
    if (dragOriginBounds || !value || typeof value !== 'object') return;
    const { screenX, screenY } = value as { screenX?: unknown; screenY?: unknown };
    if (!isCoordinate(screenX) || !isCoordinate(screenY)) return;
    dragOriginBounds = panel.getBounds();
    setInteractive(panel, true);
  });
  listen('drag-move', (_panel, value) => {
    if (!dragOriginBounds || !value || typeof value !== 'object') return;
    const { dx, dy } = value as { dx?: unknown; dy?: unknown };
    if (!isCoordinate(dx) || !isCoordinate(dy)) return;
    const x = dragOriginBounds.x + pad.left + dx;
    const y = dragOriginBounds.y + pad.top + dy;
    const rect = { x, y, ...pillSize };
    const center = centerOf(rect);
    const area = getDisplayWorkAreaForPoint(center);
    const fraction = (center.x - area.x) / area.width;
    customPillRect = { x, y, anchor: fraction < 1 / 3 ? 0 : fraction > 2 / 3 ? 1 : 0.5 };
    placePill(rect, area);
  });
  listen('drag-end', (panel) => {
    if (!dragOriginBounds) return;
    dragOriginBounds = undefined;
    setInteractive(panel, pointerInside);
    if (lingerExpired) hideAndRelease();
    else render(panel);
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    collapsed = false;
    for (const remove of removeIpcListeners.splice(0)) remove();
    clearLingerTimer();
    visible = false;
    try {
      getWindow()?.destroy();
    } finally {
      resetWindowState();
      releaseStopShortcut();
    }
  };

  return { update, dispose, isVisible: () => visible };
};
