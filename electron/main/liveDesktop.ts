import { isDesktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type { DesktopAccessDeviceStatus, DesktopResult } from '../../src/app/lib/desktopBridge';
import {
  LIVE_NOT_STARTED,
  LIVE_OPEN_TIMEOUT_MS,
  isLivePacket,
  type LiveCall,
  type LiveEvent,
  type LiveRequest,
} from '../../src/app/lib/liveDesktop';
import { isShellApprovalUrl } from './bundleProtocol';
import type { CopilotSource } from './copilotCapture';
import { bindingFromStatus } from './desktopAccessConsent';
import { MINDROOM_APP_IDS } from './desktopAccessApps';
import {
  activeControllerScope,
  hasControllerConfig,
  isRecord,
  otherSlotsStopped,
} from './desktopBridgeStatus';
import { handle, isAuthorized, onMainFrameNavigation } from './ipc';

export type LiveCaptureProvider = {
  getCopilotCapture(
    sender: Electron.WebContents
  ): { shareId: string; source: CopilotSource } | undefined;
  onCopilotCaptureChange(listener: () => void): () => void;
};

type Options = {
  getMainWindow: () => Electron.BrowserWindow | undefined;
  consumeGesture: () => boolean;
  overlayReady: (account: string) => boolean;
  capture: LiveCaptureProvider;
  bridge: {
    supportsLiveDesktop?(): boolean;
    hasPendingStart?(): boolean;
    lastStatus(): DesktopAccessDeviceStatus | null;
    request(action: string, params: Record<string, unknown>, timeout: number): Promise<unknown>;
  };
};

const denied = { ok: false, code: 'LIVE_UNAVAILABLE' } as const;
const notStarted = { ok: false, code: LIVE_NOT_STARTED } as const;
const ok = { ok: true, value: undefined } as const;
const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 512 && /^[!-~]+$/.test(value);

function parse(args: unknown[]): LiveRequest | undefined {
  const [msg] = args;
  if (args.length !== 1 || !isRecord(msg)) return undefined;
  const {
    kind,
    shareId,
    packet,
    accountKey,
    roomId,
    userId,
    deviceId,
    agentUserId,
    agentDeviceId,
    trackSid,
  } = msg;
  if (typeof shareId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(shareId))
    return undefined;
  const count = Object.keys(msg).length;
  if (count === 2 && (kind === 'stop' || kind === 'ack')) return { kind, shareId };
  if (count === 3 && kind === 'packet' && isLivePacket(packet)) return { kind, shareId, packet };
  if (
    count === 9 &&
    (kind === 'open' || kind === 'eligible') &&
    isDesktopAccountKey(accountKey) &&
    isId(roomId) &&
    roomId.startsWith('!') &&
    isId(userId) &&
    userId.startsWith('@') &&
    isId(agentUserId) &&
    agentUserId.startsWith('@') &&
    userId !== agentUserId &&
    isId(deviceId) &&
    isId(agentDeviceId) &&
    isId(trackSid)
  ) {
    return {
      kind,
      accountKey,
      roomId,
      userId,
      deviceId,
      agentUserId,
      agentDeviceId,
      shareId,
      trackSid,
    };
  }
  return undefined;
}

// This is the original live-control compatibility boundary, not a viewing allowlist.
const CONTROL_WINDOWS = new Set([
  'com.apple.TextEdit',
  'com.apple.Preview',
  'com.apple.iWork.Pages',
  'com.apple.iWork.Keynote',
  'com.apple.iWork.Numbers',
  'com.apple.Notes',
  'com.apple.dt.Xcode',
  'com.apple.Safari',
  'com.google.Chrome',
  'org.mozilla.firefox',
  'com.microsoft.edgemac',
  'com.microsoft.VSCode',
  'com.microsoft.Word',
  'com.microsoft.Excel',
  'com.microsoft.Powerpoint',
  'com.figma.Desktop',
  'md.obsidian',
  'org.libreoffice.script',
  'com.sublimetext.4',
]);
// As in the native capture helper, including credential UI hosted by the OS.
const PRIVATE_OWNERS = [
  'com.apple.securityagent',
  'com.apple.localauthentication',
  'com.apple.loginwindow',
  'com.apple.keychainaccess',
  'com.apple.passwords',
  'com.1password',
  'com.agilebits.onepassword',
  'com.bitwarden',
  'org.keepassxc',
  'com.dashlane',
  'me.proton.pass',
  'in.sinew.enpass',
  'com.lastpass',
  'com.callpod.keeper',
  'com.nordsec.nordpass',
];

// Live input currently requires PID routing. Even computer scope cannot make a display actionable.
function selectedWindow(
  { bridge, capture }: Options,
  owner: Electron.WebContents,
  shareId: string
) {
  if (!bridge.supportsLiveDesktop?.()) return undefined;
  const current = capture.getCopilotCapture(owner);
  const source = current?.source;
  if (current?.shareId !== shareId || source?.kind !== 'window') return undefined;
  const id = source.appId.toLowerCase();
  return !MINDROOM_APP_IDS.has(source.appId) &&
    !PRIVATE_OWNERS.some((prefix) => id.startsWith(prefix)) &&
    CONTROL_WINDOWS.has(source.appId)
    ? source
    : undefined;
}

// Never use a renderer snapshot, infer a grant from saved consent, or launch a stopped helper.
function binding(options: Options, owner: Electron.WebContents, call: LiveCall) {
  const source = selectedWindow(options, owner, call.shareId);
  const status = options.bridge.lastStatus();
  const slot = status?.accounts[call.accountKey];
  if (
    !source ||
    !status?.device.permissions.gui_permissions_ready ||
    !slot ||
    !otherSlotsStopped(status, call.accountKey) ||
    !options.overlayReady(call.accountKey) ||
    !hasControllerConfig(slot) ||
    !slot.config.enabled ||
    slot.bridge.state !== 'control' ||
    slot.pairing.session_state !== 'ready' ||
    slot.pairing.user_id !== call.userId ||
    slot.pairing.device_id === call.deviceId
  )
    return undefined;
  const matches = slot.config.controllers.filter(
    (c) => c.user_id === call.agentUserId && c.device_id === call.agentDeviceId
  );
  const [controller] = matches;
  if (!controller || matches.length !== 1) return undefined;
  const key = controller.controller_key;
  if (slot.config.controllers.some((c) => c !== controller && c.controller_key === key))
    return undefined;
  const pairing = bindingFromStatus(slot, key);
  const scope = activeControllerScope(slot, key);
  if (
    !pairing?.allowedRequesterIds.includes(call.userId) ||
    !scope ||
    (scope !== 'computer' && !slot.config.allowed_app_ids.includes(source.appId))
  ) {
    return undefined;
  }
  const target = {
    kind: source.kind,
    window_id: source.windowId,
    app_id: source.appId,
    pid: source.pid,
  };
  return {
    target,
    fingerprint: JSON.stringify([target, slot.config.revision, pairing, controller, scope]),
    lease: slot.authority.controllers[key]?.lease_remaining_seconds,
  };
}

/** A single, one-shot route for the primary app. Capture, helper and call stop independently. */
export function registerLiveDesktopCapture(options: Options) {
  const { getMainWindow, consumeGesture, bridge, capture } = options;
  let spent: { shareId: string; closing?: Promise<DesktopResult<void>> } | undefined;
  let active:
    | {
        accountKey: string;
        close: () => void;
        check: () => boolean;
        host: (event: Record<string, unknown>) => void;
        request: (msg: Exclude<LiveRequest, LiveCall>) => Promise<DesktopResult<void>>;
      }
    | undefined;

  async function open(call: LiveCall, owner: Electron.WebContents) {
    const { shareId } = call;
    if (active || spent?.shareId === shareId) return denied;
    if (call.kind === 'open' && (!getMainWindow()?.isFocused() || !consumeGesture()))
      return notStarted;
    // A starting account counts as active in the helper even while its status says stopped.
    const pin = !bridge.hasPendingStart?.() && binding(options, owner, call);
    if (call.kind === 'eligible') return pin ? ok : denied;
    if (!pin) return notStarted;
    const frame = owner.mainFrame;
    const keys = { account_key: call.accountKey, share_id: shareId };
    const authorized = () =>
      getMainWindow()?.webContents === owner &&
      isAuthorized({ sender: owner, senderFrame: frame }, owner) &&
      !isShellApprovalUrl(frame.url);
    let offered = false;
    let pending = 0;
    const queue: { packet: string; expires: number }[] = [];
    let ackTimer: ReturnType<typeof setTimeout> | undefined;
    const notify = (event: LiveEvent) => {
      try {
        if (!authorized()) return false;
        frame.send('desktop:live-event', event);
        return true;
      } catch {
        return false;
      }
    };
    const closeHelper = async () => {
      try {
        await bridge.request('live_desktop_close', keys, 2000);
        return ok;
      } catch {
        return denied;
      }
    };
    const stop = (helperClosed = false) => {
      if (active?.close !== close) return denied;
      active = undefined;
      clearTimeout(ackTimer);
      clearTimeout(deadline);
      clearTimeout(leaseTimer);
      unsubscribe();
      owner.off('destroyed', close);
      unwatchNavigation();
      owner.off('render-process-gone', close);
      owner.off('unresponsive', close);
      if (spent?.shareId !== shareId) return notStarted;
      // Computer Access can detach first. Let Chat join this same bounded close RPC.
      spent.closing = helperClosed ? Promise.resolve(ok) : closeHelper();
      notify(helperClosed ? { shareId, closed: true } : { shareId });
      return spent.closing;
    };
    const close = () => {
      void stop();
    };
    const check = () => {
      if (active?.close !== close) return false;
      try {
        if (authorized() && binding(options, owner, call)?.fingerprint === pin.fingerprint)
          return true;
      } catch {
        // The frame or native capture can disappear before its final notification.
      }
      close();
      return false;
    };
    const pump = () => {
      const next = queue[0];
      if (!next || ackTimer) return;
      const remaining = next.expires - performance.now();
      if (remaining <= 0 || !notify({ shareId, packet: next.packet })) close();
      else ackTimer = setTimeout(close, remaining);
    };
    const deadline = setTimeout(close, LIVE_OPEN_TIMEOUT_MS);
    const leaseTimer = pin.lease && pin.lease > 0 ? setTimeout(close, pin.lease * 1000) : undefined;
    const unsubscribe = capture.onCopilotCaptureChange(check);
    owner.once('destroyed', close);
    const unwatchNavigation = onMainFrameNavigation(owner, close);
    owner.once('render-process-gone', close);
    owner.once('unresponsive', close);
    active = {
      accountKey: call.accountKey,
      close,
      check,
      host(event) {
        if (event.account_key !== keys.account_key || event.share_id !== shareId || !check())
          return;
        if (event.type === 'live_desktop_closed') {
          void stop(true);
        } else if (
          event.type !== 'live_desktop_packet' ||
          !isLivePacket(event.packet) ||
          queue.length >= 64
        ) {
          close();
        } else {
          // Only the trusted helper can originate the encrypted ping, after physical consent
          // and the authenticated Olm response. Until then there is no inbound data route.
          offered = true;
          queue.push({ packet: event.packet, expires: performance.now() + 3000 });
          pump();
        }
      },
      async request(msg) {
        if (msg.shareId !== shareId) return denied;
        if (msg.kind === 'stop') return stop();
        if (!offered || !check()) return denied;
        if (msg.kind === 'ack' && ackTimer) {
          clearTimeout(ackTimer);
          ackTimer = undefined;
          queue.shift();
          pump();
          return ok;
        }
        // Write in receipt order, without waiting behind pending confirmation for a cancel.
        if (msg.kind === 'packet' && pending < 16) {
          pending += 1;
          try {
            await bridge.request('live_desktop_packet', { ...keys, packet: msg.packet }, 5000);
            return check() ? ok : denied;
          } catch {
            close();
            return denied;
          } finally {
            pending -= 1;
          }
        }
        close();
        return denied;
      },
    };
    try {
      if (!check()) return notStarted;
      // The gesture only requests a prompt. The helper holds the device-wide interlock,
      // requires a physical decision before offering, and replies only after READY.
      spent = { shareId };
      await bridge.request(
        'live_desktop_open',
        {
          ...keys,
          source: pin.target,
          room_id: call.roomId,
          track_sid: call.trackSid,
          user_id: call.userId,
          device_id: call.deviceId,
          agent_user_id: call.agentUserId,
          agent_device_id: call.agentDeviceId,
        },
        LIVE_OPEN_TIMEOUT_MS
      );
      if (offered && check()) {
        clearTimeout(deadline);
        return ok;
      }
    } catch {
      // A failed consent surface, timeout or uncertain helper reply never triggers a retry.
    }
    close();
    return denied;
  }

  handle(
    'desktop:live',
    () => {
      const owner = getMainWindow()?.webContents;
      return owner && !isShellApprovalUrl(owner.mainFrame.url) ? [owner] : [];
    },
    parse,
    async (msg, owner) => {
      if ('accountKey' in msg) return open(msg, owner);
      if (msg.kind === 'stop' && spent?.shareId === msg.shareId && spent.closing)
        return spent.closing;
      return active?.request(msg) ?? denied;
    }
  );
  return {
    close: (accountKey?: string) => {
      if (accountKey === undefined || active?.accountKey === accountKey) active?.close();
    },
    check: () => active?.check(),
    host: (event: Record<string, unknown>) => active?.host(event),
  };
}
