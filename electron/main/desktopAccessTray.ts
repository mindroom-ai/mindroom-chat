import { Menu, Tray, nativeImage } from 'electron';
import {
  fullAccessControlState,
  hasActiveControlAuthority,
  needsDesktopAccessRevoke,
  scopeDesktopAccessSnapshot,
  type ScopedDesktopAccess,
} from '../../src/app/lib/desktopAccessStatus';
import type { DesktopAccessSnapshot } from '../../src/app/lib/desktopBridge';

// 36x36 (18pt at 2x) MindRoom M from android/app/src/main/res/drawable/ic_launcher_monochrome.xml
// (opaque black on transparent for macOS template rendering).
const TRAY_ICON_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAAB+klEQVR4nOyXO0sDQRSFjxLBRgT/gwi+wU7wXVkIgoUWirUP/AFWaiPaqtHSRy0IFnZi4QNfiIUYsEmvlSEICuq5zg0O68bdnQSMsAc+dnPv7OzJ3ZndmXKUmMpRYvp3hmrICmlA4WrRvmrgaKifpMg0uSHzpALRJdcskEvtK6V9+6rMJ1ZF1siYT+6OjJNrhFMb2YJ/hXfIFMnYQW+FumH+gZ8ZaMfnZIlUIr8kt6xt8z3uMb1Xtx20K5QkEwivB5hqnXni7WST1CK85N5TXkMfiK530kFOLTPH8B8KQfq6ppBpnyadlhnoeYfmnORiSCop07eenGisVYHGJLcGh6pHNfQIU5UZ8gIzpefIhTKnMcnJFO8iT4igqGPokPTpubzotvRo6xZmsN9a1/QgpBfXMTRCrnzMQGOSG4aDXA01kcQv+YS2iaz4ax+k2FCQSs5QAm7KFKnND7lWSJYf8ibO+uSymluGg1wNyVtdvlWN5MiKH2nM6Tsmcn1kOaVJL5nU30lXIyiSIeC7WkVRPO2DFBsKkm1oI6DtG9lGdMki7jWgzXruxLs7GITZwlR74vdkSI8ukr3ZLqnzxJ/JKNnPBbyPbA9mYXVsxVZhFvCuZkR32kfSiskOpd42I8q3fxKjszBb5gMUVwOkmSzC7OsQxtCfKZ72QfoEAAD//xD0RRcAAAAGSURBVAMA7FVa3xaEAy4AAAAASUVORK5CYII=';

export type DesktopAccessTrayCallbacks = {
  onRevokeAll: () => void;
  onOpenMainWindow: () => void;
  onOpenSettings: () => void;
};

export type DesktopAccessTrayHandle = {
  sync(snapshot: DesktopAccessSnapshot): void;
  destroy(): void;
};

const isBridgeActive = (snapshot: ScopedDesktopAccess): boolean => {
  const state = snapshot.status?.bridge.state;
  return (
    snapshot.helperRunning &&
    (state === 'observe_only' || state === 'control' || state === 'stopping')
  );
};

const accountSnapshots = (snapshot: DesktopAccessSnapshot): ScopedDesktopAccess[] =>
  Object.keys(snapshot.accounts).map((key) => scopeDesktopAccessSnapshot(snapshot, key));

const fullAccessAgentNames = (accounts: ScopedDesktopAccess[]): string[] => {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | undefined): void => {
    const trimmed = name?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    names.push(trimmed);
  };
  for (const account of accounts) {
    const controllers = account.status?.config.controllers ?? [];
    for (const [key, consent] of Object.entries(account.consent)) {
      if (fullAccessControlState(account, key) !== 'active') continue;
      if (consent.agentName) {
        add(consent.agentName);
        continue;
      }
      const matched = controllers.find((c) => c.controller_key === key);
      if (matched) {
        for (const agent of matched.allowed_agent_names) add(agent);
      }
    }
  }
  return names;
};

const formatAccountStatusLabel = (accounts: ScopedDesktopAccess[]): string => {
  const active = accounts.filter(isBridgeActive);
  if (active.length === 0) return 'MindRoom · Stopped';
  if (active.every((account) => account.status?.bridge.state === 'stopping')) {
    return 'MindRoom · Stopping';
  }
  const fullControl = active.flatMap((account) =>
    Object.keys(account.consent).map((key) => fullAccessControlState(account, key))
  );
  if (fullControl.includes('active')) {
    const names = fullAccessAgentNames(active);
    return names.length > 0
      ? `MindRoom · Full Access (${names.join(', ')})`
      : 'MindRoom · Full Access';
  }
  if (fullControl.includes('paused') && !active.some(hasActiveControlAuthority)) {
    return 'MindRoom · Control paused';
  }
  return 'MindRoom · Active';
};

export const formatTrayStatusLabel = (snapshot: DesktopAccessSnapshot): string =>
  formatAccountStatusLabel(accountSnapshots(snapshot));

export const createDesktopAccessTray = (
  callbacks: DesktopAccessTrayCallbacks,
  options?: { enabled?: boolean }
): DesktopAccessTrayHandle => {
  const enabled = options?.enabled ?? process.platform === 'darwin';
  let tray: Tray | undefined;

  const destroy = (): void => {
    if (tray && !tray.isDestroyed()) {
      tray.destroy();
    }
    tray = undefined;
  };

  const ensureTray = (): Tray => {
    if (tray && !tray.isDestroyed()) return tray;
    const icon = nativeImage.createFromBuffer(Buffer.from(TRAY_ICON_PNG_BASE64, 'base64'), {
      scaleFactor: 2,
    });
    icon.setTemplateImage(true);
    tray = new Tray(icon);
    return tray;
  };

  const sync = (snapshot: DesktopAccessSnapshot): void => {
    if (!enabled) return;
    if (!Object.values(snapshot.accounts).some(({ status }) => needsDesktopAccessRevoke(status))) {
      destroy();
      return;
    }
    const instance = ensureTray();
    const statusLabel = formatTrayStatusLabel(snapshot);
    instance.setToolTip(statusLabel);
    const menu = Menu.buildFromTemplate([
      { label: statusLabel, enabled: false },
      { label: 'Revoke All Access', click: callbacks.onRevokeAll },
      { type: 'separator' },
      { label: 'Open MindRoom Chat', click: callbacks.onOpenMainWindow },
      { label: 'Computer Access Settings...', click: callbacks.onOpenSettings },
    ]);
    instance.setContextMenu(menu);
  };

  return { sync, destroy };
};
