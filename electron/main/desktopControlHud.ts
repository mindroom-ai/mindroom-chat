import { globalShortcut } from 'electron';
import { hasActiveControlAuthority } from '../../src/app/lib/desktopAccessStatus';
import type { DesktopAccessSnapshot } from '../../src/app/lib/desktopBridge';
import {
  HUD_STOP_ACCELERATOR,
  PAUSED,
  deriveDesktopControlHudState,
  hasDesktopControlHudAuthority,
  makeHudViewState,
} from './desktopControlHudView';
import { startNativeControlHud, type StartNativeHud } from './nativeControlHud';

export const HUD_DEFAULT_LINGER_MS = 1500;

type DesktopControlHudOptions = {
  onStop: () => void;
  onWindows?: (ids: number[]) => void;
  platform?: NodeJS.Platform;
  lingerMs?: number;
  appNamesById?: Readonly<Record<string, string>>;
  nativeBinaryPath?: string;
  nativeIconPath?: string;
  startNativeHud?: StartNativeHud;
  registerStopShortcut?: (handler: () => void) => boolean;
  unregisterStopShortcut?: () => void;
};

export type DesktopControlHudHandle = {
  setYielding(account: string, yielding: boolean): void;
  update(snapshot: DesktopAccessSnapshot, stopping?: boolean): void;
  dispose(): void;
  controlHudPid(): number | undefined;
};

type Connection = { hud?: ReturnType<StartNativeHud> };

export const createDesktopControlHud = ({
  onStop,
  onWindows,
  platform = process.platform,
  lingerMs = HUD_DEFAULT_LINGER_MS,
  appNamesById,
  nativeBinaryPath,
  nativeIconPath,
  startNativeHud = nativeBinaryPath
    ? (callbacks) => startNativeControlHud(nativeBinaryPath, nativeIconPath, callbacks)
    : undefined,
  registerStopShortcut = (cb) => globalShortcut.register(HUD_STOP_ACCELERATOR, cb),
  unregisterStopShortcut = () => globalShortcut.unregister(HUD_STOP_ACCELERATOR),
}: DesktopControlHudOptions): DesktopControlHudHandle => {
  let connection: Connection | undefined;
  // A retiring panel can still be visible when the next session starts.
  const windows = new Map<Connection, number[]>();
  const publishWindows = () => onWindows?.([...new Set(Array.from(windows.values()).flat())]);
  // The session (including linger) owns the Stop shortcut even if no panel is available.
  let active = false;
  let shortcutRegistered = false;
  let collapsed = false;
  let nativeDragging = false;
  let lingerExpired = false;
  let lingerTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let label = '';
  let stopHint = '';
  const yielding = new Set<string>();
  let latest: DesktopAccessSnapshot | undefined;

  const clearLinger = () => {
    clearTimeout(lingerTimer);
    lingerTimer = undefined;
    lingerExpired = false;
  };
  const releaseStopShortcut = () => {
    if (!shortcutRegistered) return;
    shortcutRegistered = false;
    try {
      unregisterStopShortcut();
    } catch {
      // Electron may have already torn down shortcuts during quit.
    }
  };
  const hideAndRelease = () => {
    clearLinger();
    const wasActive = active;
    active = false;
    nativeDragging = false;
    releaseStopShortcut();
    if (wasActive) connection?.hud?.hide();
  };
  const scheduleLingerHide = () => {
    if (lingerTimer !== undefined || lingerExpired) return;
    const expire = () => {
      lingerTimer = undefined;
      if (nativeDragging) lingerExpired = true;
      else hideAndRelease();
    };
    if (Number.isFinite(lingerMs) && lingerMs > 0) lingerTimer = setTimeout(expire, lingerMs);
    else expire();
  };
  const handleStopTrigger = () => {
    if (active) onStop();
  };
  const failNative = (attempt: Connection, error: unknown) => {
    if (connection !== attempt) return;
    connection = undefined;
    nativeDragging = false;
    console.warn('[desktop control HUD] Native HUD unavailable:', error);
    if (lingerExpired) hideAndRelease();
    attempt.hud?.dispose();
  };
  const showNative = (attempt: Connection) => {
    try {
      attempt.hud?.show(makeHudViewState(label, stopHint, collapsed));
    } catch (error) {
      failNative(attempt, error);
    }
  };
  const connectNative = () => {
    if (!startNativeHud) return;
    const attempt: Connection = {};
    connection = attempt;
    try {
      const hud = startNativeHud({
        onWindows: (ids) => {
          if (connection !== attempt) return;
          windows.set(attempt, ids);
          publishWindows();
        },
        onFailure: (error) => failNative(attempt, error),
        onEvent: (event) => {
          if (connection !== attempt || !active) return;
          if (event === 'stop') handleStopTrigger();
          if (event === 'toggle-collapse') {
            collapsed = !collapsed;
            showNative(attempt);
          }
          if (event === 'drag-start') nativeDragging = true;
          if (event === 'drag-end' && nativeDragging) {
            nativeDragging = false;
            if (lingerExpired) hideAndRelease();
          }
        },
      });
      void hud.closed.then(() => {
        if (windows.delete(attempt)) publishWindows();
      });
      if (connection === attempt) attempt.hud = hud;
      else hud.dispose();
    } catch (error) {
      failNative(attempt, error);
    }
  };

  const update = (snapshot: DesktopAccessSnapshot, stopping = false) => {
    if (platform !== 'darwin' || disposed) return;
    latest = snapshot;
    for (const key of yielding) {
      const status = snapshot.accounts[key]?.status;
      if (!status || !hasActiveControlAuthority({ ...snapshot, status })) yielding.delete(key);
    }
    const next = deriveDesktopControlHudState(snapshot, {
      platform,
      appNamesById,
      yielding,
      stopping,
    });
    if (!next.visible) {
      const hasAuthority = hasDesktopControlHudAuthority(snapshot);
      if (!hasAuthority) collapsed = false;
      if (active && hasAuthority) {
        // A complete yield can occur between status polls. Never linger a
        // stale pause or restore a potentially different account's target.
        if (label === PAUSED) {
          label = 'Controlling your Mac';
          if (connection) showNative(connection);
        }
        scheduleLingerHide();
      } else hideAndRelease();
      return;
    }
    clearLinger();
    if (!active) {
      active = true;
      try {
        shortcutRegistered = registerStopShortcut(handleStopTrigger);
      } catch {
        shortcutRegistered = false;
      }
      // Try at most once per session; rapid actions/status updates must not cause a crash loop.
      if (!connection) connectNative();
    }
    label = next.label;
    stopHint = shortcutRegistered ? next.stopHint : '';
    if (connection) showNative(connection);
  };

  const dispose = () => {
    disposed = true;
    active = false;
    clearLinger();
    releaseStopShortcut();
    const hud = connection?.hud;
    connection = undefined;
    hud?.dispose();
  };

  const setYielding = (account: string, paused: boolean) => {
    if (!latest || disposed || !latest.accounts[account] || paused === yielding.has(account))
      return;
    if (paused) yielding.add(account);
    else yielding.delete(account);
    update(latest);
  };

  return { update, setYielding, dispose, controlHudPid: () => connection?.hud?.pid() };
};
