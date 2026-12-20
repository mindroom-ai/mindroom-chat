import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopResult } from '../../src/app/lib/desktopBridge';
import { APP_ORIGIN } from './bundleProtocol';
import {
  getCopilotCapture,
  onCopilotCaptureChange,
  registerCopilotCapture,
} from './copilotCapture';

const { handle, spawn, permission } = vi.hoisted(() => ({
  handle: vi.fn(),
  spawn: vi.fn(),
  permission: vi.fn(() => 'granted'),
}));
vi.mock('electron', () => ({
  ipcMain: { handle },
  BrowserWindow: { fromWebContents: () => win },
  systemPreferences: { getMediaAccessStatus: permission },
}));
vi.mock('node:child_process', () => ({ spawn }));

const win = Object.assign(new EventEmitter(), {
  isVisible: () => true,
  isMinimized: () => false,
});
const helper = () =>
  Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
const sender = Object.assign(new EventEmitter(), {
  mainFrame: { url: `${APP_ORIGIN}/home`, origin: APP_ORIGIN, send: vi.fn() },
  isDestroyed: () => false,
});
const owner = sender as unknown as Electron.WebContents;
const invoke = (name: string, ...args: unknown[]): Promise<DesktopResult<string>> => {
  const handler = handle.mock.calls.find(([key]) => key === `desktop:copilot-${name}`)?.[1];
  return handler({ sender, senderFrame: sender.mainFrame }, ...args);
};
const source = { kind: 'window', windowId: 5, appId: 'org.example.Editor_2', pid: 42 };
const selected = JSON.stringify({ type: 'selected', source, windowIds: [9], mode: 'stills' });
const agent = '@agent:example.org:8448';
const picking = { agentId: agent, mediaE2EE: true };
const withOffer = { ...picking, nativeVideo: true };
const start = async (request = picking) => {
  const result = await invoke('start', request);
  if (!result.ok) throw new Error('no picker');
  return result.value;
};
const windows = vi.fn();
let child: ReturnType<typeof helper>;
let dispose: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  child = helper();
  spawn.mockReturnValue(child);
  dispose = registerCopilotCapture(() => [owner], '/mock/binary', windows);
});
afterEach(() => {
  dispose();
  vi.useRealTimers();
});

describe('native copilot session', () => {
  it.each([true, false])(
    'requires explicit mode and passes the warning flag only without media E2EE: %s',
    async (mediaE2EE) => {
      for (const stale of [agent, { agentId: agent }, { agentId: agent, mediaE2EE: 'false' }])
        expect(await invoke('start', stale)).toMatchObject({ ok: false });
      expect(spawn).not.toHaveBeenCalled();
      expect(await invoke('start', { agentId: agent, mediaE2EE })).toMatchObject({ ok: true });
      expect(spawn.mock.calls[0]?.[1]).toEqual([
        '--parent-pid',
        String(process.pid),
        '--agent',
        agent,
        ...(mediaE2EE ? [] : ['--no-media-e2ee']),
      ]);
    }
  );

  it.each([true, false])(
    'launches a native-video offer only for an exact positive: %s',
    async (mediaE2EE) => {
      for (const value of [false, 'true', 1, null, undefined])
        expect(await invoke('start', { agentId: agent, mediaE2EE, nativeVideo: value })).toEqual({
          ok: false,
          code: 'BAD_ARGUMENTS',
        });
      expect(
        await invoke('start', { agentId: agent, mediaE2EE, nativeVideo: true, extra: true })
      ).toEqual({
        ok: false,
        code: 'BAD_ARGUMENTS',
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(await invoke('start', { agentId: agent, mediaE2EE, nativeVideo: true })).toMatchObject(
        { ok: true }
      );
      expect(spawn.mock.calls[0]?.[1]).toEqual([
        '--parent-pid',
        String(process.pid),
        '--agent',
        agent,
        ...(mediaE2EE ? [] : ['--no-media-e2ee']),
        '--native-video',
      ]);
    }
  );

  it('reports missing Screen Recording without requesting access or starting a child', async () => {
    permission.mockReturnValueOnce('not-determined');
    expect(await invoke('start', picking)).toEqual({ ok: false, code: 'SCREEN_PERMISSION' });
    expect(permission).toHaveBeenCalledWith('screen');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('distinguishes a blocked picker from a normal cancel', async () => {
    const id = await start();
    child.stdout.write('{"type":"unavailable"}\n');
    expect(sender.mainFrame.send).toHaveBeenCalledWith('desktop:copilot-stopped', id, true);
  });

  it.each([
    ['no-windows', true],
    ['unverified', false],
  ] as const)(
    'drains %s after helper exit for both Stop and ready (ready pending: %s)',
    async (reason, pendingReady) => {
      const id = await start();
      const pending = pendingReady ? invoke('ready', id) : undefined;
      child.emit('exit', 0, null);
      child.stdout.write(`${JSON.stringify({ type: 'unavailable', reason })}\n`);
      child.emit('close', 0, null);
      expect(sender.mainFrame.send.mock.calls).toEqual([['desktop:copilot-stopped', id, reason]]);
      expect(await invoke('ready', 'wrong')).toEqual({ ok: false, code: 'NOT_READY' });
      expect(await (pending ?? invoke('ready', id))).toEqual({ ok: false, code: reason });
      expect(await invoke('frame', id)).toMatchObject({ ok: false });
      expect(getCopilotCapture(owner)).toBeUndefined();
    }
  );

  it.each([false, true])('drops unknown or late reasons (selected: %s)', async (picked) => {
    const id = await start();
    if (picked) child.stdout.write(`${selected}\n`);
    child.emit('exit', 0, null);
    const reason = picked ? 'no-windows' : 'arbitrary detail';
    child.stdout.write(`${JSON.stringify({ type: 'unavailable', reason })}\n`);
    expect(sender.mainFrame.send.mock.calls).toEqual([['desktop:copilot-stopped', id, true]]);
    expect(await invoke('ready', id)).toEqual({ ok: false, code: 'NOT_READY' });
  });

  it('fences an exited child immediately but drains a final normal Stop, not late pixels', async () => {
    const id = await start();
    child.stdout.write(`${selected}\n`);
    const first = invoke('frame', id);
    child.stdout.write('{"type":"frame","jpeg":"/9j/2Q=="}\n');
    await first;
    vi.advanceTimersByTime(250);
    const pending = invoke('frame', id);
    child.emit('exit', 0, null);
    expect(getCopilotCapture(owner)).toBeUndefined();
    child.stdout.write('{"type":"frame","jpeg":"/9j/2Q=="}\n{"type":"stop"}\n');
    expect(await pending).toMatchObject({ ok: false });
    expect(sender.mainFrame.send).toHaveBeenCalledWith('desktop:copilot-stopped', id, false);
  });

  it.each(['stills', 'openai_live_video'])(
    'pins the native %s selection and fences Stop and late frames',
    async (mode) => {
      expect(await invoke('start', { ...picking, source })).toMatchObject({ ok: false });
      expect(await invoke('start', { ...picking, mode })).toMatchObject({ ok: false });
      expect(await invoke('start', { ...picking, agentId: '@agent:host\n' })).toMatchObject({
        ok: false,
      });
      expect(spawn).not.toHaveBeenCalled();
      const shareId = await start(mode === 'openai_live_video' ? withOffer : picking);
      expect(shareId).toMatch(/^[0-9a-f-]{36}$/);
      expect(await invoke('start', picking)).toMatchObject({ ok: false });
      const ready = invoke('ready', shareId);
      const selection = JSON.stringify({ type: 'selected', source, windowIds: [9], mode });
      child.stdout.write(selection.slice(0, 4));
      child.stdout.write(`${selection.slice(4)}\n`);
      expect(await ready).toEqual({ ok: true, value: { mode, kind: source.kind } });
      expect(windows).toHaveBeenCalledWith(child, [9]);
      expect(getCopilotCapture(owner)).toBeUndefined();
      expect(child.stdin.read()).toBeNull();
      expect(await invoke('frame', 'wrong')).toMatchObject({ ok: false });
      const reply = invoke('frame', shareId);
      expect(child.stdin.read().toString()).toBe('frame\n');
      expect(await invoke('frame', shareId)).toMatchObject({ ok: false });
      child.stdout.write('{"type":"frame","jpeg":"/9j/2Q=="}\n');
      expect(await reply).toEqual({ ok: true, value: '/9j/2Q==' });
      expect(getCopilotCapture(owner)).toEqual({ source, shareId });
      expect(getCopilotCapture({} as Electron.WebContents)).toBeUndefined();
      const invalidated = vi.fn(() => getCopilotCapture(owner));
      const off = onCopilotCaptureChange(invalidated);
      vi.advanceTimersByTime(250);
      const pending = invoke('frame', shareId);
      child.stdout.write('{"type":"stop"}\n');
      expect(invalidated).toHaveReturnedWith(undefined);
      off();
      expect(sender.mainFrame.send).toHaveBeenCalledWith('desktop:copilot-stopped', shareId, false);
      expect(windows).toHaveBeenLastCalledWith(child, []);
      child.stdout.write('{"type":"frame","jpeg":"/9j/2Q=="}\n');
      expect(await pending).toMatchObject({ ok: false });
      expect(getCopilotCapture(owner)).toBeUndefined();
    }
  );

  it.each([true, 'unknown', undefined])(
    'rejects an invalid helper viewing mode: %s',
    async (mode) => {
      const id = await start();
      const ready = invoke('ready', id);
      child.stdout.write(`${JSON.stringify({ type: 'selected', source, windowIds: [9], mode })}\n`);
      expect(await ready).toEqual({ ok: false, code: 'NOT_READY' });
      expect(await invoke('frame', id)).toMatchObject({ ok: false });
    }
  );

  it('rejects native video from a picker launched without the offer', async () => {
    const id = await start();
    const ready = invoke('ready', id);
    const reply = { type: 'selected', source, windowIds: [9], mode: 'openai_live_video' };
    child.stdout.write(`${JSON.stringify(reply)}\n`);
    expect(await ready).toEqual({ ok: false, code: 'NOT_READY' });
    expect(await invoke('frame', id)).toMatchObject({ ok: false });
    expect(child.stdin.read()).toBeNull();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('reports whole-display live viewing without exposing the display ID to the renderer', async () => {
    const id = await start(withOffer);
    const ready = invoke('ready', id);
    const display = { kind: 'display', displayId: '8' };
    const reply = { type: 'selected', source: display, windowIds: [9], mode: 'openai_live_video' };
    child.stdout.write(`${JSON.stringify(reply)}\n`);
    expect(await ready).toEqual({
      ok: true,
      value: { mode: 'openai_live_video', kind: 'display' },
    });
    expect(child.stdin.read()).toBeNull();
  });

  it.each([
    ['stills', true],
    ['openai_live_video', 'live-timeout'],
  ] as const)(
    'expires an idle %s selection without capturing or leaving the Stop HUD',
    async (mode, reason) => {
      const id = await start(mode === 'openai_live_video' ? withOffer : picking);
      child.stdout.write(`${JSON.stringify({ type: 'selected', source, windowIds: [9], mode })}\n`);
      expect(await invoke('ready', id)).toEqual({ ok: true, value: { mode, kind: source.kind } });
      vi.advanceTimersByTime(14_999);
      expect(child.kill).not.toHaveBeenCalled();
      expect(child.stdin.read()).toBeNull();
      vi.advanceTimersByTime(1);
      expect(child.kill).toHaveBeenCalledOnce();
      expect(windows).toHaveBeenLastCalledWith(child, []);
      expect(sender.mainFrame.send).toHaveBeenCalledWith('desktop:copilot-stopped', id, reason);
      expect(await invoke('frame', id)).toMatchObject({ ok: false });
      expect(getCopilotCapture(owner)).toBeUndefined();
    }
  );

  it('does not let a stalled next frame renew a prior source lease', async () => {
    const id = await start();
    child.stdout.write(`${selected}\n`);
    const reply = invoke('frame', id);
    child.stdout.write('{"type":"frame","jpeg":"/9j/2Q=="}\n');
    await reply;
    vi.advanceTimersByTime(1500);
    const late = invoke('frame', id);
    vi.advanceTimersByTime(500);
    expect(getCopilotCapture(owner)).toBeUndefined();
    expect(child.kill).toHaveBeenCalled();
    expect(await late).toMatchObject({ ok: false });
  });

  it('invalidates the live relay before giving a pause indication to the page', async () => {
    const id = await start();
    child.stdout.write(`${selected}\n`);
    const first = invoke('frame', id);
    child.stdout.write('{"type":"frame","jpeg":"/9j/2Q=="}\n');
    await first;
    vi.advanceTimersByTime(250);
    const paused = invoke('frame', id);
    child.stdout.write('{"type":"paused"}\n');
    expect(getCopilotCapture(owner)).toBeUndefined();
    expect(await paused).toEqual({ ok: true, value: '' });
  });

  it.each(['navigation', 'crash', 'oversize', 'timeout', 'error', 'revoke', 'hide', 'minimize'])(
    'closes a pending picker on %s',
    async (why) => {
      const id = await start();
      const pending = invoke('ready', id);
      if (why === 'navigation') {
        sender.emit('did-start-navigation', { isMainFrame: false, url: '/canvas-frame.html' });
        expect(child.kill).not.toHaveBeenCalled();
        sender.emit('did-start-navigation', { isMainFrame: true });
        expect(sender.listenerCount('did-start-navigation')).toBe(0);
      }
      if (why === 'hide' || why === 'minimize') win.emit(why);
      if (why === 'crash') sender.emit('render-process-gone');
      if (why === 'oversize') child.stdout.write('a'.repeat(2 ** 21 + 1));
      if (why === 'timeout') vi.advanceTimersByTime(70_000);
      if (why === 'error') child.stdin.emit('error', new Error('EPIPE'));
      if (why === 'revoke') await invoke('stop', id);
      expect(child.kill).toHaveBeenCalled();
      expect(await pending).toMatchObject({ ok: false });
      expect(sender.listenerCount('destroyed')).toBe(0);
    }
  );
});
