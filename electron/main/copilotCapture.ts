import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { BrowserWindow, systemPreferences } from 'electron';
import type { CopilotCaptureMode, CopilotStop } from '../../src/app/lib/desktopBridge';
import { isRecord } from './desktopBridgeStatus';
import { handle, isAuthorized, onMainFrameNavigation, type Result } from './ipc';

/** Never accepted over renderer IPC. The native picker pins this until it exits. */
export type CopilotSource =
  | { kind: 'display'; displayId: string }
  | { kind: 'window'; windowId: number; appId: string; pid: number };

type Owners = () => readonly Electron.WebContents[];
type HudWindows = (owner: object, windowIds: readonly number[]) => void;
const closed = { ok: false, code: 'NOT_READY' } as const;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());
const freshMs = 2_000;
const positiveId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= 0xffffffff;

function sourceOf(input: unknown): CopilotSource | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const { kind, displayId, pid, appId, windowId } = input as Record<string, unknown>;
  if (
    kind === 'display' &&
    typeof displayId === 'string' &&
    positiveId(Number(displayId)) &&
    String(Number(displayId)) === displayId
  )
    return { kind, displayId };
  if (
    kind === 'window' &&
    positiveId(pid) &&
    positiveId(windowId) &&
    typeof appId === 'string' &&
    /^[a-zA-Z0-9.-]{1,255}$/.test(appId)
  )
    return { kind, pid, appId, windowId };
  return undefined;
}

let current: ReturnType<typeof openPicker> | undefined;
// A fast rejection can precede even the start reply. Retain only a failure, never a live binding.
const refused = new WeakMap<Electron.WebFrameMain, { shareId: string; code: string }>();
// Keep Quick Capture exclusions through process retirement, even if a new picker opens.
const pickers = new Set<number>();
export const getPickerPids = () => [...pickers];
export const getCopilotCapture = (sender: Electron.WebContents) =>
  current?.sender === sender ? current.live() : undefined;
export const onCopilotCaptureChange = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function openPicker(
  sender: Electron.WebContents,
  owners: Owners,
  binary: string,
  agent: string,
  mediaE2EE: boolean,
  nativeVideo: boolean,
  hud: HudWindows
) {
  const win = BrowserWindow.fromWebContents(sender);
  if (!win?.isVisible() || win.isMinimized()) throw new Error('No visible call window');
  const shareId = randomUUID();
  const args = ['--parent-pid', String(process.pid), '--agent', agent];
  if (!mediaE2EE) args.push('--no-media-e2ee');
  if (nativeVideo) args.push('--native-video');
  const child = spawn(binary, args, {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const { pid } = child;
  if (pid !== undefined) pickers.add(pid);
  let exited = false;
  const senderFrame = sender.mainFrame;
  refused.delete(senderFrame);
  const valid = () => owners().includes(sender) && isAuthorized({ sender, senderFrame }, sender);
  let selected: CopilotSource | undefined;
  let initial = true;
  let lastRequest = -Infinity;
  let healthyUntil = -Infinity;
  let resolveReady!: (result: Result<CopilotCaptureMode | false>) => void;
  const ready = new Promise<Result<CopilotCaptureMode | false>>((resolve) => {
    resolveReady = resolve;
  });
  let pending: ((result: Result<string>) => void) | undefined;
  let timeout: NodeJS.Timeout;
  let buffer = '';
  const stop = () => finish(true);
  const finish = (reason: CopilotStop) => {
    if (current?.shareId !== shareId) return;
    current = undefined;
    clearTimeout(timeout);
    buffer = '';
    win.off('hide', stop);
    win.off('minimize', stop);
    sender.off('destroyed', stop);
    sender.off('render-process-gone', stop);
    unwatchNavigation();
    if (!exited) child.kill();
    if (typeof reason === 'string') {
      refused.set(senderFrame, { shareId, code: reason });
      resolveReady({ ok: false, code: reason });
    } else resolveReady(reason ? closed : { ok: true, value: false });
    pending?.(closed);
    changed();
    hud(child, []);
    if (valid()) senderFrame.send('desktop:copilot-stopped', shareId, reason);
  };
  const expire = (ms: number, onExpiry = stop) => {
    clearTimeout(timeout);
    timeout = setTimeout(onExpiry, ms);
  };
  const frame = (): Promise<Result<string>> => {
    const now = performance.now();
    if (!selected || pending || now - lastRequest < 200) return Promise.resolve(closed);
    lastRequest = now;
    // An outstanding pull cannot extend the previous source freshness lease.
    if (healthyUntil === -Infinity) expire(freshMs);
    return new Promise((resolve) => {
      pending = resolve;
      child.stdin.write('frame\n');
    });
  };
  const receive = (line: string) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    if (!valid()) return stop();
    if (message.type === 'stop') return finish(false);
    if (message.type === 'unavailable') {
      const { reason } = message;
      if (initial && (reason === 'no-windows' || reason === 'unverified')) return finish(reason);
      return stop();
    }
    initial = false;
    if (exited) return;
    if (message.type === 'selected' && !selected) {
      const { windowIds: ids, mode } = message;
      const source = sourceOf(message.source);
      if (
        !source ||
        (mode !== 'stills' &&
          (mode !== 'openai_live_video' || !nativeVideo || source.kind !== 'window')) ||
        !Array.isArray(ids) ||
        ids.length !== 1 ||
        !positiveId(ids[0])
      )
        return stop();
      selected = source;
      hud(child, [ids[0]]);
      // Wait for a publication matching the call's media mode and encrypted device consent.
      expire(15_000, mode === 'openai_live_video' ? () => finish('live-timeout') : stop);
      return resolveReady({ ok: true, value: mode });
    }
    // A pipe callback can run before an overdue timer after a main-loop stall.
    // A new pull must never restore a lease that expired while awaiting its reply.
    const now = performance.now();
    if (
      !pending ||
      now - lastRequest >= freshMs ||
      (healthyUntil !== -Infinity && now >= healthyUntil)
    )
      return stop();
    const jpeg = message.type === 'paused' ? '' : message.jpeg;
    if (
      message.type !== 'paused' &&
      (message.type !== 'frame' ||
        typeof jpeg !== 'string' ||
        !jpeg.startsWith('/9j/') ||
        jpeg.length > 1_866_668)
    )
      return stop();
    const deliver = pending;
    pending = undefined;
    const wasHealthy = healthyUntil > now;
    healthyUntil = jpeg ? lastRequest + freshMs : -Infinity;
    if (jpeg) expire(healthyUntil - performance.now());
    else selected = undefined;
    if (wasHealthy !== Boolean(jpeg)) changed();
    deliver({ ok: true, value: jpeg as string });
  };
  // One request outstanding. Cap even a malformed newline-free child reply.
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (current?.shareId !== shareId) return;
    if (buffer.length + chunk.length > 2 ** 21) return stop();
    buffer += chunk;
    try {
      while (current?.shareId === shareId && buffer.includes('\n')) {
        const end = buffer.indexOf('\n');
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        receive(line);
      }
    } catch {
      stop();
    }
  });
  // Electron disables background throttling; DOM visibility alone misses Cmd-H.
  win.once('hide', stop);
  win.once('minimize', stop);
  sender.once('destroyed', stop);
  sender.once('render-process-gone', stop);
  const unwatchNavigation = onMainFrameNavigation(sender, stop);
  child.once('exit', () => {
    if (pid !== undefined) pickers.delete(pid);
    if (current?.shareId !== shareId) return;
    // Node may report exit before the last line of stdout. Revoke the live
    // binding now and drain only a terminal Stop/unavailable, never pixels.
    exited = true;
    selected = undefined;
    changed();
    expire(250);
  });
  child.once('close', stop).on('error', stop);
  child.stdout.on('error', stop).once('end', stop);
  child.stdin.on('error', stop);
  expire(65_000); // Native picker itself expires after sixty seconds.
  const live = () =>
    selected && healthyUntil > performance.now() && valid()
      ? { shareId, source: selected }
      : undefined;
  return { sender, shareId, ready, live, frame, stop };
}

export function registerCopilotCapture(owners: Owners, binary: string, hud: HudWindows = () => {}) {
  const parseId = (args: unknown[]) =>
    args.length === 1 && typeof args[0] === 'string' ? args[0] : undefined;
  const session = (id: string, sender: Electron.WebContents) =>
    current?.shareId === id && current.sender === sender ? current : undefined;
  // Both forms require an explicit media mode; only the third key can offer native video.
  const parseStart = (args: unknown[]) => {
    const [request] = args;
    if (args.length !== 1 || !isRecord(request)) return undefined;
    const keys = Object.keys(request);
    const { agentId, mediaE2EE, nativeVideo } = request;
    const offered = keys.length === 3 && keys.includes('nativeVideo') && nativeVideo === true;
    if ((keys.length !== 2 && !offered) || !keys.includes('agentId') || !keys.includes('mediaE2EE'))
      return undefined;
    return typeof agentId === 'string' && typeof mediaE2EE === 'boolean'
      ? { agentId, mediaE2EE, offered }
      : undefined;
  };
  handle('desktop:copilot-start', owners, parseStart, async (request, sender) => {
    const { agentId, mediaE2EE, offered } = request;
    if (
      current ||
      agentId.length > 255 ||
      !/^@[a-zA-Z0-9._=+/-]+:[a-zA-Z0-9.[\]:-]+$/.test(agentId)
    )
      return closed;
    if (systemPreferences.getMediaAccessStatus('screen') !== 'granted')
      return { ok: false, code: 'SCREEN_PERMISSION' };
    current = openPicker(sender, owners, binary, agentId, mediaE2EE, offered, hud);
    return { ok: true, value: current.shareId };
  });
  handle('desktop:copilot-ready', owners, parseId, async (id, sender) => {
    const failure = refused.get(sender.mainFrame);
    if (failure?.shareId !== id) return session(id, sender)?.ready ?? closed;
    refused.delete(sender.mainFrame);
    return { ok: false, code: failure.code };
  });
  handle(
    'desktop:copilot-frame',
    owners,
    parseId,
    async (id, sender) => session(id, sender)?.frame() ?? closed
  );
  handle('desktop:copilot-stop', owners, parseId, async (id, sender) => {
    session(id, sender)?.stop();
    return { ok: true, value: undefined };
  });
  return () => current?.stop();
}
