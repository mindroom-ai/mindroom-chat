import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type { DesktopResult } from '../../src/app/lib/desktopBridge';
import { APP_ORIGIN } from './bundleProtocol';
import { normalizeHelperStatus } from './desktopBridgeStatus';
import { registerLiveDesktopCapture, type LiveCaptureProvider } from './liveDesktop';

const mocks = vi.hoisted(() => ({
  ipcMain: { handle: vi.fn() },
  dialog: { showMessageBox: vi.fn() },
}));
vi.mock('electron', () => mocks);

const userId = '@self:matrix.test:8448';
const homeserver = 'https://matrix.test:8448';
const accountKey = desktopAccountKey(homeserver, userId);
const shareId = '91fcb8ce-9461-4dec-b981-cf5647474aa0';
const open = {
  kind: 'open',
  accountKey,
  shareId,
  roomId: '!agent:matrix.test:8448',
  trackSid: 'TR_1',
  userId,
  deviceId: 'CALL',
  agentUserId: '@mindroom_helper:matrix.test:8448',
  agentDeviceId: 'AGENT',
};
const eligible = { ...open, kind: 'eligible' };
const keys = { account_key: accountKey, share_id: shareId };
const packet = 'YWJj';
const send = { kind: 'packet', shareId, packet };
const event = { v: 2, type: 'live_desktop_packet', ...keys, packet };
const source = { kind: 'window', windowId: 45, appId: 'com.apple.TextEdit', pid: 999 } as const;

function setup() {
  const frame = { origin: APP_ORIGIN, url: `${APP_ORIGIN}/`, send: vi.fn() };
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    isFocused: () => true,
  });
  const sender = wc as unknown as Electron.WebContents;
  const win = { webContents: sender, isFocused: () => true } as Electron.BrowserWindow;
  const controller = {
    controller_key: 'controller',
    user_id: open.agentUserId,
    device_id: 'AGENT',
    ed25519: 'key',
    pairing_id: 'pin',
    allowed_requester_ids: [userId],
    allowed_agent_names: ['helper'],
  };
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
      controllers: [controller],
      allowed_app_ids: [source.appId],
    },
    bridge: { state: 'control' },
    authority: { ...grant, controllers: { controller: grant } },
    pairing: { homeserver, session_state: 'ready', user_id: userId, device_id: 'HELPER' },
  };
  const accounts: Record<string, unknown> = { [accountKey]: slot };
  const bridge = {
    supportsLiveDesktop: vi.fn(() => true),
    request: vi.fn(
      async (_action: string, _params: unknown, _timeout?: number): Promise<unknown> => ({})
    ),
    lastStatus: () =>
      normalizeHelperStatus({
        device: { permissions: { gui_permissions_ready: true } },
        accounts,
      }),
  };
  const consumeGesture = vi.fn(() => true);
  let change: (() => void) | undefined;
  const capture = {
    getCopilotCapture: vi.fn<LiveCaptureProvider['getCopilotCapture']>((owner) =>
      owner === sender ? { shareId, source } : undefined
    ),
    onCopilotCaptureChange: (listener: () => void) => {
      change = listener;
      return () => {
        change = undefined;
      };
    },
  };
  const relay = registerLiveDesktopCapture({
    bridge,
    capture,
    consumeGesture,
    overlayReady: () => true,
    getMainWindow: () => win,
  });
  const invoke = mocks.ipcMain.handle.mock.lastCall?.[1] as (
    e: unknown,
    arg: unknown
  ) => Promise<DesktopResult<void>>;
  const request = (args: unknown, senderFrame: unknown = frame) =>
    invoke({ sender, senderFrame }, args);
  // Happy path: after physical confirmation the helper pings, then completes READY.
  bridge.request.mockImplementation(async (action) => {
    if (action === 'live_desktop_open') {
      relay.host(event);
      await request({ kind: 'ack', shareId });
      frame.send.mockClear();
    }
    return {};
  });
  return {
    wc,
    frame,
    controller,
    grant,
    slot,
    accounts,
    bridge,
    request,
    consumeGesture,
    capture,
    relay,
    change: () => change?.(),
  };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('live desktop IPC', () => {
  it('opens only an existing controller lease on the picker source, then relays opaque packets in order', async () => {
    const { bridge, relay, request, frame, grant } = setup();
    expect((await request(open)).ok).toBe(true);
    expect(bridge.request).toHaveBeenCalledExactlyOnceWith(
      'live_desktop_open',
      {
        ...keys,
        room_id: open.roomId,
        track_sid: open.trackSid,
        user_id: userId,
        device_id: 'CALL',
        agent_user_id: open.agentUserId,
        agent_device_id: 'AGENT',
        source: { kind: 'window', window_id: 45, app_id: source.appId, pid: 999 },
      },
      expect.any(Number)
    );
    expect((await request(send)).ok).toBe(true);
    expect(bridge.request).toHaveBeenLastCalledWith(
      'live_desktop_packet',
      { ...keys, packet },
      expect.any(Number)
    );
    relay.host({ ...event, account_key: 'b'.repeat(64) });
    relay.host({ ...event, share_id: 'wrong' });
    expect(frame.send).not.toHaveBeenCalled();
    relay.host(event);
    relay.host({ ...event, packet: 'ZGVm' });
    expect(frame.send).toHaveBeenCalledExactlyOnceWith('desktop:live-event', { shareId, packet });
    await request({ kind: 'ack', shareId });
    expect(frame.send).toHaveBeenLastCalledWith('desktop:live-event', { shareId, packet: 'ZGVm' });
    grant.control_available = false;
    relay.check();
    expect(frame.send).toHaveBeenLastCalledWith('desktop:live-event', { shareId });
    expect(bridge.request).toHaveBeenLastCalledWith('live_desktop_close', keys, expect.any(Number));
    expect((await request(send)).ok).toBe(false);
  });

  it('rejects subframes, renderer-chosen source, arbitrary RPCs, malformed packets and missing opt-in', async () => {
    const { bridge, request, frame, consumeGesture } = setup();
    expect((await request(open, { ...frame })).ok).toBe(false);
    for (const bad of [
      send,
      { kind: 'eligible', shareId },
      { ...eligible, agentDeviceId: 'OTHER' },
      { ...open, source },
      { ...open, kind: 'grant_control' },
      { ...open, deviceId: 'HELPER' },
      { ...open, agentDeviceId: 'OTHER' },
      { ...open, shareId: 'wrong' },
      { ...open, accountKey: 'a'.repeat(64) },
    ]) {
      expect((await request(bad)).ok).toBe(false);
    }
    consumeGesture.mockReturnValueOnce(false);
    expect((await request(open)).ok).toBe(false);
    expect(mocks.dialog.showMessageBox).not.toHaveBeenCalled();
    expect(bridge.request).not.toHaveBeenCalled();
  });

  it('fences stale inputs during a pending operation', async () => {
    const { bridge, request, change, capture } = setup();
    expect((await request(open)).ok).toBe(true);
    for (const bad of [
      { ...send, packet: 'x'.repeat(12001) },
      { ...send, action: 'shell' },
      { ...send, packet: '?' },
      { ...send, shareId: 'wrong' },
    ])
      expect((await request(bad)).ok).toBe(false);
    let release!: () => void;
    bridge.request.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    const first = request(send);
    // The encrypted cancel must reach the helper without waiting for an earlier action.
    expect((await request({ ...send, packet: 'd29yaw==' })).ok).toBe(true);
    capture.getCopilotCapture.mockReturnValue(undefined);
    change();
    expect(bridge.request).toHaveBeenLastCalledWith('live_desktop_close', keys, expect.any(Number));
    release();
    expect((await first).ok).toBe(false);
  });

  it('does not turn a controller-generated gesture into consent or retry a refused open', async () => {
    const { bridge, request, relay, frame } = setup();
    let refuse!: () => void;
    bridge.request.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        refuse = () => reject(new Error('Local consent refused'));
      })
    );
    // The existing controller can produce a mouse-up. Only the helper can accept the opt-in.
    const opening = request(open);
    expect(mocks.dialog.showMessageBox).not.toHaveBeenCalled();
    expect((await request({ kind: 'approve', shareId })).ok).toBe(false);
    expect((await request(send)).ok).toBe(false);
    relay.host({ ...event, share_id: 'stale' });
    expect(frame.send).not.toHaveBeenCalled();
    expect(bridge.request).toHaveBeenCalledTimes(1);
    refuse();
    expect((await opening).ok).toBe(false);
    expect((await request(open)).ok).toBe(false);
    expect(bridge.request.mock.calls.map(([action]) => action)).toEqual([
      'live_desktop_open',
      'live_desktop_close',
    ]);
  });

  it('passes bootstrap only after the first helper ping and remains pending through READY', async () => {
    const { bridge, request, relay, frame } = setup();
    let ready!: () => void;
    bridge.request.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        ready = resolve;
      })
    );
    const settled = vi.fn();
    const opening = request(open).then(settled);
    expect(bridge.request).toHaveBeenCalledWith('live_desktop_open', expect.any(Object), 25000);
    expect((await request({ kind: 'ack', shareId })).ok).toBe(false);
    expect((await request(send)).ok).toBe(false);
    expect(frame.send).not.toHaveBeenCalled();
    relay.host(event);
    expect(frame.send).toHaveBeenCalledWith('desktop:live-event', { shareId, packet });
    expect((await request(send)).ok).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    ready();
    await opening;
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    await request({ kind: 'stop', shareId });
  });

  it('refuses an open completed without a helper ping', async () => {
    const { bridge, request } = setup();
    bridge.request.mockResolvedValueOnce({});
    expect((await request(open)).ok).toBe(false);
    expect((await request(send)).ok).toBe(false);
  });

  it.each(['stop', 'pause', 'pairing', 'frame', 'timeout'])(
    'cancels a pending physical approval on %s and fences late results',
    async (reason) => {
      const { bridge, request, relay, capture, change, controller, frame, wc } = setup();
      let ready!: () => void;
      bridge.request.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          ready = resolve;
        })
      );
      vi.useFakeTimers();
      const opening = request(open);
      if (reason === 'timeout') vi.advanceTimersByTime(25000);
      if (reason === 'stop') await request({ kind: 'stop', shareId });
      if (reason === 'pause') {
        capture.getCopilotCapture.mockReturnValueOnce(undefined);
        change();
      }
      if (reason === 'pairing') controller.pairing_id = 'new';
      if (reason === 'frame') wc.mainFrame = { ...frame };
      relay.check();
      expect(bridge.request).toHaveBeenLastCalledWith(
        'live_desktop_close',
        keys,
        expect.any(Number)
      );
      ready();
      expect((await opening).ok).toBe(false);
      expect((await request(send)).ok).toBe(false);
      expect((await request(open, wc.mainFrame)).ok).toBe(false);
    }
  );

  it('bounds helper bursts before the renderer can publish them', async () => {
    const { request, relay, bridge, frame } = setup();
    expect((await request(open)).ok).toBe(true);
    for (let n = 0; n < 65; n += 1) relay.host(event);
    expect(frame.send).toHaveBeenCalledTimes(2);
    expect(frame.send).toHaveBeenLastCalledWith('desktop:live-event', { shareId });
    expect(bridge.request).toHaveBeenLastCalledWith('live_desktop_close', keys, expect.any(Number));
  });

  it('requires every other slot to be explicitly stopped before consent', async () => {
    const { accounts, request, bridge, relay } = setup();
    const other = 'b'.repeat(64);
    for (const state of ['observe_only', 'control', 'stopping', 'faulted', 'unknown']) {
      accounts[other] = { account_key: other, bridge: { state } };
      expect((await request(eligible)).ok).toBe(false);
      expect(await request(open)).toEqual({ ok: false, code: 'LIVE_NOT_STARTED' });
    }
    expect(bridge.request).not.toHaveBeenCalled();
    accounts[other] = { account_key: other, bridge: { state: 'stopped' } };
    expect((await request(eligible)).ok).toBe(true);
    expect((await request(open)).ok).toBe(true);
    accounts[other] = { account_key: other, bridge: { state: 'observe_only' } };
    relay.check();
    expect((await request(send)).ok).toBe(false);
    expect(bridge.request).toHaveBeenLastCalledWith('live_desktop_close', keys, 2000);
  });

  it('rechecks the grant without spending a gesture or the share before a prompt', async () => {
    const { request, grant, consumeGesture, bridge } = setup();
    expect((await request(eligible)).ok).toBe(true);
    grant.control_available = false;
    expect((await request(eligible)).ok).toBe(false);
    expect(consumeGesture).not.toHaveBeenCalled();
    expect(await request(open)).toEqual({ ok: false, code: 'LIVE_NOT_STARTED' });
    expect(bridge.request).not.toHaveBeenCalled();
    grant.control_available = true;
    expect((await request(eligible)).ok).toBe(true);
    expect((await request(open)).ok).toBe(true);
    await request({ kind: 'stop', shareId });
    expect((await request(eligible)).ok).toBe(false);
  });

  it.each([
    { main: true, closed: true },
    { main: true, closed: false },
    { main: false, closed: true },
    { main: false, closed: false },
  ])('detaches immediately and waits for close: %o', async ({ main, closed }) => {
    const { request, bridge, relay } = setup();
    expect((await request(open)).ok).toBe(true);
    let release!: () => void;
    bridge.request.mockReturnValueOnce(
      new Promise<void>((resolve, reject) => {
        release = () => (closed ? resolve() : reject(new Error('timeout')));
      })
    );
    // Main can detach first (Computer Access Stop). Chat must observe the same close result.
    if (main) relay.close(accountKey);
    const settled = vi.fn();
    const stopping = request({ kind: 'stop', shareId }).then(settled);
    expect((await request(send)).ok).toBe(false);
    expect((await request(open)).ok).toBe(false);
    expect(settled).not.toHaveBeenCalled();
    release();
    await stopping;
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ ok: closed }));
    expect(bridge.request).toHaveBeenCalledTimes(2);
    expect((await request(eligible)).ok).toBe(false);
  });

  it('does not turn newly viewable apps into control targets even with computer scope', async () => {
    const { capture, request, grant, bridge } = setup();
    grant.control_scope = 'computer';
    for (const appId of [
      'com.apple.Terminal',
      'chat.mindroom.app',
      'com.1password.1password',
      'com.apple.SecurityAgent',
    ]) {
      capture.getCopilotCapture.mockReturnValue({ shareId, source: { ...source, appId } });
      expect((await request(eligible)).ok).toBe(false);
      expect((await request(open)).ok).toBe(false);
    }
    expect(bridge.request).not.toHaveBeenCalled();
  });

  it('only offers a pinned window, even with computer scope or a later source switch', async () => {
    const { capture, request, grant, bridge, change, consumeGesture } = setup();
    const display = { kind: 'display' as const, displayId: '2' };
    expect((await request(eligible)).ok).toBe(true);
    expect(consumeGesture).not.toHaveBeenCalled();
    expect(bridge.request).not.toHaveBeenCalled();
    grant.control_scope = 'computer';
    capture.getCopilotCapture.mockReturnValueOnce({ shareId, source: display });
    expect((await request(eligible)).ok).toBe(false);
    capture.getCopilotCapture.mockReturnValueOnce({ shareId, source: display });
    expect((await request(open)).ok).toBe(false);
    expect((await request(open)).ok).toBe(true);
    capture.getCopilotCapture.mockReturnValue({ shareId, source: { ...source, pid: 123 } });
    change();
    expect(bridge.request).toHaveBeenLastCalledWith('live_desktop_close', keys, expect.any(Number));
    expect((await request(open)).ok).toBe(false);
  });

  it('fences packets and discards the queue on helper loss, without closing a new helper session', async () => {
    const { request, relay, bridge, frame } = setup();
    expect((await request(open)).ok).toBe(true);
    relay.host(event);
    relay.host(event);
    relay.host({ ...keys, v: 2, type: 'live_desktop_closed' });
    relay.host(event);
    expect(frame.send).toHaveBeenCalledTimes(2);
    expect(frame.send).toHaveBeenLastCalledWith('desktop:live-event', { shareId, closed: true });
    expect((await request({ kind: 'ack', shareId })).ok).toBe(false);
    expect(bridge.request).toHaveBeenCalledTimes(1);
  });

  it.each(['unsupported', 'disabled', 'observe_only', 'ambiguous', 'requester', 'scope'])(
    'denies %s',
    async (why) => {
      const { slot, controller, bridge, request } = setup();
      if (why === 'unsupported') bridge.supportsLiveDesktop.mockReturnValue(false);
      if (why === 'disabled') slot.config.enabled = false;
      if (why === 'observe_only') slot.bridge.state = 'observe_only';
      if (why === 'ambiguous') slot.config.controllers.push(controller);
      if (why === 'requester') controller.allowed_requester_ids = [];
      if (why === 'scope') slot.config.allowed_app_ids = [];
      expect((await request(eligible)).ok).toBe(false);
      expect((await request(open)).ok).toBe(false);
      expect(bridge.request).not.toHaveBeenCalled();
    }
  );

  it.each(['did-start-navigation', 'render-process-gone', 'destroyed', 'stalled'])(
    'closes once on %s',
    async (reason) => {
      vi.useFakeTimers();
      const { wc, bridge, request, relay } = setup();
      expect((await request(open)).ok).toBe(true);
      relay.host(event);
      if (reason === 'stalled') vi.advanceTimersByTime(5000);
      else if (reason === 'did-start-navigation') {
        wc.emit(reason, { isMainFrame: false, url: '/canvas-frame.html' });
        expect(bridge.request).toHaveBeenCalledOnce();
        wc.emit(reason, { isMainFrame: true });
        expect(wc.listenerCount(reason)).toBe(0);
        expect(bridge.request).toHaveBeenCalledTimes(2);
      } else wc.emit(reason);
      expect(bridge.request).toHaveBeenCalledTimes(2);
      relay.close();
      expect(bridge.request.mock.calls.map(([action]) => action)).toEqual([
        'live_desktop_open',
        'live_desktop_close',
      ]);
      expect((await request(send)).ok).toBe(false);
    }
  );
});
