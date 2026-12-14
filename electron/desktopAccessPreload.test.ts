import { afterEach, expect, it, vi } from 'vitest';
import type { DesktopBridge, DesktopShellEvent } from '../src/app/lib/desktopBridge';

const { exposeInMainWorld, on, invoke, sendSync } = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(name: string, bridge: DesktopBridge) => void>(),
  on: vi.fn<
    (channel: string, listener: (_event: unknown, payload: DesktopShellEvent) => void) => void
  >(),
  sendSync: vi.fn<() => unknown>(() => 'code'),
  invoke: vi.fn(async () => ({ ok: true })),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld },
  ipcRenderer: { on, invoke, sendSync },
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ['--mindroom-desktop-access=1', true, false],
  ['--mindroom-shell-approval=1', false, true],
  ['--mindroom-quick-capture=1', false, false],
] as const)('keeps the status surface opt-in for %s', async (arg, main, shell) => {
  vi.resetModules();
  vi.stubGlobal('window', { addEventListener: vi.fn() });
  const argv = process.argv;
  try {
    process.argv = [...argv, arg];
    await import('./preload');
  } finally {
    process.argv = argv;
  }
  const bridge = exposeInMainWorld.mock.lastCall![1];
  expect(Boolean(bridge.desktopAccess)).toBe(main);
  expect(Boolean(bridge.shellApproval)).toBe(shell);
  if (main) {
    await bridge.desktopAccess!.status();
    await bridge.desktopAccess!.status('reconnect');
    expect(invoke.mock.calls).toEqual([
      ['desktop:access-status'],
      ['desktop:access-status', 'reconnect'],
    ]);
  }
  if (shell) {
    expect(Object.keys(bridge.shellApproval!)).toEqual(['status', 'decideShell']);
    await bridge.shellApproval!.status();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desktop:shell-approval-status');
  }

  const listener = vi.fn();
  bridge.onShellEvent(listener);
  const [, deliver] = on.mock.lastCall!;
  const desktopStatus = { type: 'desktop-access-status', snapshot: {} } as DesktopShellEvent;
  const approvalStatus = {
    type: 'shell-approval-status',
    pending: null,
  } satisfies DesktopShellEvent;
  deliver(undefined, desktopStatus);
  deliver(undefined, approvalStatus);
  expect(listener.mock.calls).toEqual(main ? [[desktopStatus]] : shell ? [[approvalStatus]] : []);
});

it.each(['--mindroom-profiles=1', '--mindroom-quick-capture=1', '--mindroom-shell-approval=1'])(
  'exposes the profile bridge and events only on profile windows (%s)',
  async (arg) => {
    vi.resetModules();
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    const argv = process.argv;
    try {
      process.argv = [...argv, arg, '--mindroom-profile-id=work'];
      await import('./preload');
    } finally {
      process.argv = argv;
    }
    const bridge = exposeInMainWorld.mock.lastCall![1];
    const listener = vi.fn();
    bridge.onShellEvent(listener);
    const [, deliver] = on.mock.lastCall!;
    deliver(undefined, { type: 'profiles-changed' });
    deliver(undefined, { type: 'open-profiles' });
    if (arg === '--mindroom-profiles=1') {
      expect(bridge.profiles?.currentId).toBe('work');
      await bridge.profiles?.list();
      expect(invoke).toHaveBeenCalledExactlyOnceWith('desktop:profiles-list');
      expect(bridge.quickCapture).toBeUndefined();
      expect(bridge.shellApproval).toBeUndefined();
      expect(listener.mock.calls).toEqual([
        [{ type: 'profiles-changed' }],
        [{ type: 'open-profiles' }],
      ]);
    } else {
      expect(bridge.profiles).toBeUndefined();
      expect(listener).not.toHaveBeenCalled();
    }
  }
);

it.each([true, false])(
  'gates sync source IPC on the opt-in and active trusted paste (%s)',
  async (enabled) => {
    vi.resetModules();
    const addEventListener =
      vi.fn<
        (
          type: string,
          listener: (event: { isTrusted: boolean; eventPhase: number }) => void,
          capture: boolean
        ) => void
      >();
    vi.stubGlobal('window', { addEventListener });
    const argv = process.argv;
    try {
      process.argv = enabled ? [...argv, '--mindroom-smart-paste=1'] : argv;
      await import('./preload');
    } finally {
      process.argv = argv;
    }
    const bridge = exposeInMainWorld.mock.lastCall![1];
    expect(bridge.getPasteSource?.()).toBe('none');
    expect(sendSync).not.toHaveBeenCalled();
    const paste = addEventListener.mock.calls.find(([type]) => type === 'paste');
    if (!enabled) {
      expect(paste).toBeUndefined();
      return;
    }
    expect(paste?.[2]).toBe(true);
    paste?.[1]({ isTrusted: false, eventPhase: Event.CAPTURING_PHASE });
    expect(bridge.getPasteSource?.()).toBe('none');
    const trusted: { isTrusted: boolean; eventPhase: number } = {
      isTrusted: true,
      eventPhase: Event.CAPTURING_PHASE,
    };
    paste?.[1](trusted);
    // Blink may run a microtask checkpoint between the native capture and bubble listeners.
    await Promise.resolve();
    expect(bridge.getPasteSource?.()).toBe('code');
    expect(bridge.getPasteSource?.()).toBe('none');
    expect(sendSync).toHaveBeenCalledExactlyOnceWith('desktop:paste-source');
    sendSync.mockReturnValueOnce('com.apple.Terminal');
    paste?.[1](trusted);
    expect(bridge.getPasteSource?.()).toBe('none');
    expect(sendSync).toHaveBeenCalledTimes(2);
    paste?.[1](trusted);
    trusted.isTrusted = false;
    expect(bridge.getPasteSource?.()).toBe('none');
    trusted.isTrusted = true;
    paste?.[1](trusted);
    trusted.eventPhase = Event.NONE;
    expect(bridge.getPasteSource?.()).toBe('none');
    expect(sendSync).toHaveBeenCalledTimes(2);
  }
);
