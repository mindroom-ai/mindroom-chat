import { EventEmitter } from 'node:events';
import { constants } from 'node:fs';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type { DesktopBridge } from '../../src/app/lib/desktopBridge';

function child(pid: number) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const send = (frame: unknown) => stdout.write(`${JSON.stringify(frame)}\n`);
  const sent: { request_id?: string; action?: string; parameters?: unknown }[] = [];
  const accounts: Record<string, unknown> = {};
  const proc = Object.assign(new EventEmitter(), {
    pid,
    stdin,
    stdout,
    stderr: new PassThrough(),
    send,
    sent,
    accounts,
    kill: vi.fn(),
  });
  stdin.on('finish', () => proc.emit('exit', 0, null));
  stdin.on('data', (line: Buffer) => {
    if (line.toString() === 'frame\n') return;
    const request = JSON.parse(line.toString()) as { request_id?: string; action?: string };
    sent.push(request);
    if (!request.request_id || request.action === 'start') return;
    const result = request.action === 'status' ? { status: { device: {}, accounts } } : {};
    queueMicrotask(() =>
      send({ type: 'response', request_id: request.request_id, ok: true, result })
    );
  });
  return proc;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['lease', 'button', 'shortcut', 'pending revoke'])(
  'fences live actions on %s loss through primary services and preload',
  async (loss) => {
    vi.resetModules();
    const APP_ORIGIN = 'capacitor://localhost';
    const host = child(100),
      capture = child(101),
      overlay = child(102),
      control = child(103);
    const renderer = new EventEmitter();
    const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>();
    const senderFrame = {
      url: `${APP_ORIGIN}/`,
      origin: APP_ORIGIN,
      send: (channel: string, ...args: unknown[]) => renderer.emit(channel, {}, ...args),
    };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: senderFrame,
      isDestroyed: () => false,
    }) as unknown as Electron.WebContents;
    let bridge!: DesktopBridge;
    vi.stubGlobal('navigator', { userActivation: { isActive: true } });
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal(
      'process',
      Object.create(process, {
        platform: { value: 'darwin' },
        arch: { value: 'arm64' },
        resourcesPath: { value: '/fixture' },
        versions: { value: { ...process.versions, electron: 'test' } },
        argv: { value: ['--mindroom-copilot-capture=1', '--mindroom-desktop-access=1'] },
      })
    );
    vi.doMock('node:child_process', () => ({
      spawn: (bin: string) => {
        if (bin.endsWith('mindroom-copilot-capture')) return capture;
        if (bin.endsWith('mindroom-overlay-hud')) return overlay;
        if (bin.endsWith('mindroom-control-hud')) return control;
        expect(bin).toMatch(/MindRoom Desktop Helper$/);
        return host;
      },
    }));
    const existsSync = () => true;
    vi.doMock('node:fs', () => ({
      existsSync,
      default: { constants, existsSync, readFileSync: () => '{}' },
    }));
    vi.doMock('node:os', () => ({ default: { homedir: () => '/fixture', hostname: () => 'Mac' } }));
    const shortcuts = new Map<string, () => void>();
    vi.doMock('electron', () => ({
      BrowserWindow: {
        fromWebContents: () =>
          Object.assign(new EventEmitter(), { isVisible: () => true, isMinimized: () => false }),
      },
      app: { isPackaged: true, getPath: () => '/fixture' },
      powerMonitor: new EventEmitter(),
      systemPreferences: {
        isTrustedAccessibilityClient: () => true,
        getMediaAccessStatus: () => 'granted',
      },
      globalShortcut: {
        register: (key: string, run: () => void) => Boolean(shortcuts.set(key, run)),
        unregister: (key: string) => shortcuts.delete(key),
        unregisterAll: () => shortcuts.clear(),
      },
      ipcMain: { handle: handlers.set.bind(handlers) },
      ipcRenderer: Object.assign(renderer, {
        invoke: (name: string, arg: unknown) => handlers.get(name)!({ sender, senderFrame }, arg),
      }),
      contextBridge: {
        exposeInMainWorld: (_: string, api: DesktopBridge) => {
          bridge = api;
        },
      },
    }));
    vi.doMock('electron-updater', () => ({ autoUpdater: {} }));
    vi.doMock('./updater', () => ({ isUpdaterSupported: () => false }));
    const captureScreen = vi.fn();
    const quickFrame = { ...senderFrame, url: `${APP_ORIGIN}/quick-capture/` };
    const quick = { mainFrame: quickFrame, isDestroyed: () => false };
    vi.doMock('./quickCapture', () => ({
      createQuickCapture: () => ({ contents: () => quick, displayId: () => 8 }),
    }));
    vi.doMock('./helper', () => ({
      resolveHelperPath: () => '/fixture',
      createScreenshotHelper: () => ({ captureScreen }),
    }));
    vi.doMock('./mainWindow', () => ({
      isQuitting: () => false,
      getMainWindow: () => ({ webContents: sender, isFocused: () => true }),
    }));
    vi.doMock('./desktopAccessTray', () => ({
      createDesktopAccessTray: () => ({ sync: vi.fn(), destroy: vi.fn() }),
    }));
    const { createPrimaryServices } = await import('./primaryServices');
    const services = createPrimaryServices({
      isTest: false,
      systemVersion: '15.2',
      mainOwners: () => [sender],
      openUrl: vi.fn(),
      focusMainWindow: vi.fn(),
      openDesktopAccessSettings: vi.fn(),
      prepareForQuit: vi.fn(),
      capturePending: vi.fn(async () => false),
      releaseIdleMeeting: vi.fn(async () => true),
      hasRunningSecondaries: () => false,
      onUpdateStatusChange: vi.fn(),
    });
    const access = services.desktopAccess;
    try {
      expect(services.copilotCapture && access.isAvailable()).toBe(true);
      await import('../preload');
      const { copilotCapture: screen, liveDesktop: live } = bridge;
      if (!screen || !live) throw new Error('Missing preload surface');
      vi.useFakeTimers();
      if (loss === 'button') {
        // A second saved account still reports stopped while its start RPC is in flight.
        const other = 'b'.repeat(64);
        host.accounts[other] = {
          account_key: other,
          config: { enabled: true, controllers: [{}], allowed_app_ids: ['app'] },
          bridge: { state: 'stopped' },
        };
      }
      const starting = access.start();
      expect(host.stdout.listenerCount('data')).toBe(1);
      host.send({
        type: 'hello',
        protocol_version: 2,
        capabilities: ['overlay_v1', 'live_desktop_v1'],
      });
      expect(host.sent.at(-1)).toMatchObject({ action: 'set_excluded_windows' });
      if (loss === 'button') await vi.advanceTimersByTimeAsync(0);
      else await starting;
      const userId = '@self:test',
        agentUserId = '@agent:test',
        agentDeviceId = 'BOT';
      const homeserver = 'https://test';
      const accountKey = desktopAccountKey(homeserver, userId);
      const source = { kind: 'window', windowId: 4, appId: 'com.apple.TextEdit', pid: 42 };
      const grant = {
        control_available: true,
        control_scope: 'saved_apps',
        lease_remaining_seconds: 60,
      };
      const slot = {
        account_key: accountKey,
        config: {
          state: 'ready',
          enabled: true,
          revision: 1,
          allowed_app_ids: [source.appId],
          controllers: [
            {
              controller_key: 'c',
              user_id: agentUserId,
              device_id: agentDeviceId,
              ed25519: 'key',
              pairing_id: 'pin',
              allowed_requester_ids: [userId],
              allowed_agent_names: ['agent'],
            },
          ],
        },
        bridge: { state: 'control', active_action: { label: 'Editor' } },
        authority: { ...grant, controllers: { c: grant } },
        pairing: { homeserver, session_state: 'ready', user_id: userId, device_id: 'HELPER' },
      };
      host.send({
        type: 'status',
        status: {
          device: { permissions: { gui_permissions_ready: true } },
          accounts: { ...host.accounts, [accountKey]: slot },
        },
      });
      const windows = { type: 'overlay_windows', windowIds: [31, 34, 32, 33] };
      if (loss !== 'lease') overlay.send(windows);
      control.send({ type: 'hud_windows', windowIds: [7] });
      const frame = { v: 2, account_key: accountKey };
      host.send({ ...frame, type: 'foreground_yield', yielding: true });
      expect(control.sent.at(-1)).toMatchObject({ label: 'Paused: you have control' });
      expect(screen.nativeVideo).toBe(true);
      const started = await screen.start({
        agentId: agentUserId,
        mediaE2EE: false,
        ...(loss === 'button' && { nativeVideo: true }),
      });
      if (!started.ok) throw new Error(started.code);
      const shareId = started.value;
      const open = {
        kind: 'open',
        accountKey,
        userId,
        deviceId: 'CALL',
        agentUserId,
        agentDeviceId,
        roomId: '!call:test',
        trackSid: 'TR',
        shareId,
      } as const;
      const exclusions = () => host.sent.filter((m) => m.action === 'set_excluded_windows').at(-1);
      const mode = loss === 'button' ? 'openai_live_video' : 'stills';
      capture.send({ type: 'selected', source, windowIds: [9], mode });
      expect(await screen.ready(shareId)).toEqual({ ok: true, value: { mode, kind: 'window' } });
      access.noteGesture();
      expect((await live.request(open)).ok).toBe(false);
      const first = screen.frame(shareId);
      capture.send({ type: 'frame', jpeg: '/9j/2Q==' });
      expect((await first).ok).toBe(true);
      const eligible = { ...open, kind: 'eligible' } as const;
      if (loss === 'lease' || loss === 'button') {
        // Neither delayed HUD readiness nor a concurrent start may spend this share.
        expect((await live.request(eligible)).ok).toBe(false);
        access.noteGesture();
        expect(await live.request(open)).toEqual({ ok: false, code: 'LIVE_NOT_STARTED' });
        expect(host.sent.some((m) => m.action === 'live_desktop_open')).toBe(false);
        const refresh = vi.fn();
        const unsubscribe = bridge.onShellEvent(({ type }) => {
          if (type === 'desktop-access-status') refresh();
        });
        if (loss === 'lease') overlay.send(windows);
        else {
          const start = host.sent.find((m) => m.action === 'start');
          expect(start?.request_id).toBeTruthy();
          host.send({ type: 'response', request_id: start?.request_id, ok: false });
          await starting;
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(refresh).toHaveBeenCalled();
        unsubscribe();
      }
      expect(exclusions()).toMatchObject({
        v: 2,
        parameters: {
          window_ids: [7, 9, 31, 34, 32, 33],
          interactive_window_ids: [7, 9, 32, 33],
          overlay_available: true,
        },
      });
      expect((await live.request(eligible)).ok).toBe(true);
      expect((await live.request(open)).ok).toBe(false);
      const event = vi.fn();
      const off = live.listen(event);
      access.noteGesture();
      const opening = live.request(open);
      expect(host.sent.at(-1)).toMatchObject({
        action: 'live_desktop_open',
        parameters: {
          source: { kind: 'window', window_id: 4, app_id: source.appId, pid: 42 },
          share_id: shareId,
        },
      });
      const packet = 'YWJj';
      const input = { kind: 'packet', shareId, packet } as const;
      const reply = { ...frame, type: 'live_desktop_packet', share_id: shareId, packet };
      host.send(reply);
      expect((await opening).ok).toBe(true);
      expect((await live.request(input)).ok).toBe(true);
      expect(event).toHaveBeenCalledWith({ shareId, packet });
      await live.request({ kind: 'ack', shareId });
      if (loss !== 'lease') {
        const accelerator = 'CommandOrControl+Shift+Escape';
        host.stdin.removeAllListeners('finish'); // The helper still owns its storage after EOF.
        try {
          if (loss === 'pending revoke') {
            const revoking = access.stopActiveControl();
            expect(host.sent.at(-1)).toMatchObject({ action: 'revoke_control' });
            host.stdout.emit('error', new Error('broken pipe'));
            await expect(revoking).rejects.toMatchObject({ code: 'helper_exited' });
          } else if (loss === 'button') host.stdin.emit('error', new Error('EPIPE'));
          else host.stdout.end();
          await vi.advanceTimersByTimeAsync(100);
          expect(event).toHaveBeenLastCalledWith({ shareId });
          expect(overlay.stdin.writableEnded).toBe(true);
          expect(control.sent.at(-1)).toMatchObject({ type: 'show', label: 'Stopping control…' });
          expect((await live.request(input)).ok).toBe(false);
          expect(capture.kill).not.toHaveBeenCalled();
          expect(host.kill).not.toHaveBeenCalled();
          if (loss === 'button') control.send({ type: 'stop' });
          await vi.advanceTimersByTimeAsync(1399);
          if (loss === 'button') control.send({ type: 'stop' });
          expect(host.kill).not.toHaveBeenCalled();
          // Keep the independent share fresh past the escalation deadline.
          const refresh = screen.frame(shareId);
          capture.send({ type: 'frame', jpeg: '/9j/2Q==' });
          expect((await refresh).ok).toBe(true);
          if (loss === 'shortcut') {
            await vi.advanceTimersByTimeAsync(301);
            expect(host.kill).not.toHaveBeenCalled();
            shortcuts.get(accelerator)?.();
          } else await vi.advanceTimersByTimeAsync(1);
          expect(host.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
          await vi.advanceTimersByTimeAsync(1499);
          shortcuts.get(accelerator)?.();
          expect(host.kill).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(1);
          expect(host.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
          expect(shortcuts.has(accelerator)).toBe(true);
          expect(capture.kill).not.toHaveBeenCalled();
        } finally {
          host.emit('exit', null, 'SIGKILL');
        }
        expect(shortcuts.has(accelerator)).toBe(false);
        expect(control.sent.at(-1)).toMatchObject({ type: 'hide' });
        return;
      }
      await handlers.get('desktop:quick-capture-screenshot')!(
        { sender: quick, senderFrame: quickFrame },
        'screen'
      );
      expect(captureScreen).toHaveBeenCalledWith(
        8,
        process.pid,
        expect.arrayContaining([101, 102, 103])
      );
      // A second pull may still be pending when the last verified frame expires.
      vi.advanceTimersByTime(1000);
      const next = screen.frame(shareId);
      const stopped = vi.fn();
      screen.onStop(stopped);
      // Native data may be serviced before an overdue timer after a main-loop stall.
      const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 1001);
      capture.send({ type: 'frame', jpeg: '/9j/2Q==' });
      clock.mockRestore();
      expect(event).toHaveBeenLastCalledWith({ shareId });
      expect(host.sent).toContainEqual(expect.objectContaining({ action: 'live_desktop_close' }));
      expect((await next).ok).toBe(false);
      host.send(reply);
      expect(event).toHaveBeenCalledTimes(2);
      expect((await live.request(input)).ok).toBe(false);
      expect(stopped).toHaveBeenCalledWith(shareId, true);
      expect(exclusions()?.parameters).toMatchObject({
        window_ids: [7, 31, 34, 32, 33],
        interactive_window_ids: [7, 32, 33],
      });
      off();
    } finally {
      services.close();
      const stopping = access.stop();
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
      await stopping;
    }
  }
);
