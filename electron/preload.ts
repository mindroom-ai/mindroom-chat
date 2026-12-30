import { contextBridge, ipcRenderer } from 'electron';
import type { LiveEvent } from '../src/app/lib/liveDesktop';
import type {
  MeetingCaptureEvent,
  MeetingCaptureStatus,
  MeetingCaptureTelemetry,
  MeetingInputDevices,
} from '../src/app/lib/meetingCaptureTypes';
import type {
  CopilotCaptureBridge,
  CopilotStop,
  DesktopBridge,
  DesktopPasteSource,
  DesktopResult,
  DesktopShellEvent,
  DesktopUpdateCheckResult,
} from '../src/app/lib/desktopBridge';

const externalUrlForClick = (event: MouseEvent): string | undefined => {
  if (!event.isTrusted || event.button !== (event.type === 'click' ? 0 : 1)) return undefined;
  const hit = event
    .composedPath()
    .find(
      (node): node is HTMLAnchorElement | HTMLButtonElement =>
        (node instanceof HTMLAnchorElement && node.hasAttribute('href')) ||
        (node instanceof HTMLButtonElement && node.hasAttribute('data-open-external'))
    );
  // A non-editable island inside an editable area (e.g. a mention pill) still opens, as on web.
  if (!hit || hit.isContentEditable) return undefined;
  let target: string;
  if (hit instanceof HTMLButtonElement) {
    if (event.type !== 'click' || hit.disabled) return undefined;
    target = hit.getAttribute('data-open-external') ?? '';
  } else {
    // A link that saves instead of opening (Option-click, `download`) opens nothing.
    if (hit.hasAttribute('download') || (event.type === 'click' && event.altKey)) return undefined;
    target = hit.href;
  }
  try {
    const parsed = new URL(target, window.location.href);
    return parsed.origin !== window.location.origin ? parsed.href : undefined;
  } catch {
    return undefined;
  }
};

const onExternalClick = (event: MouseEvent): void => {
  const url = externalUrlForClick(event);
  if (!url) return;
  setTimeout(() => {
    if (!event.defaultPrevented) {
      void ipcRenderer.invoke('desktop:open-external', url).catch(() => undefined);
    }
  }, 0);
};
window.addEventListener('click', onExternalClick, true);
window.addEventListener('auxclick', onExternalClick, true);

const unwrapVoid = async (channel: string): Promise<void> => {
  const res = (await ipcRenderer.invoke(channel)) as DesktopResult<void>;
  if (!res.ok) throw new Error(res.code);
};

let windowFocused = true;
ipcRenderer.on('desktop:shell-event', (_event, payload: DesktopShellEvent | undefined) => {
  if (payload?.type === 'window-focus' && typeof payload.focused === 'boolean') {
    windowFocused = payload.focused;
  }
});

const titlebarControlsLeftPrefix = '--mindroom-titlebar-controls-left=';
const titlebarControlsLeftArg = process.argv
  .find((arg) => arg.startsWith(titlebarControlsLeftPrefix))
  ?.slice(titlebarControlsLeftPrefix.length);
const titlebarControlsLeft = /^\d+$/.test(titlebarControlsLeftArg ?? '')
  ? Number(titlebarControlsLeftArg)
  : 0;
const hasDesktopAccess = process.argv.includes('--mindroom-desktop-access=1');
const hasShellApproval = process.argv.includes('--mindroom-shell-approval=1');
const hasMeetingCapture = process.argv.includes('--mindroom-meeting-capture=1');

const meetingInvoke = async <T>(method: string, ...args: unknown[]): Promise<T> => {
  const res = (await ipcRenderer.invoke(`desktop:meeting:${method}`, ...args)) as DesktopResult<T>;
  if (!res.ok) throw new Error(res.code);
  return res.value;
};

let trustedPaste: ClipboardEvent | undefined;
if (process.argv.includes('--mindroom-smart-paste=1')) {
  window.addEventListener(
    'paste',
    (event) => {
      if (!event.isTrusted) return;
      trustedPaste = event;
      // Keep the event through capture and bubble; getPasteSource checks its dispatch phase.
      setTimeout(() => {
        if (trustedPaste === event) trustedPaste = undefined;
      }, 0);
    },
    true
  );
}

const hasProfiles = process.argv.includes('--mindroom-profiles=1');
const currentProfileId =
  process.argv
    .find((arg) => arg.startsWith('--mindroom-profile-id='))
    ?.slice('--mindroom-profile-id='.length) ?? 'default';

declare const __MINDROOM_SCRIPT_TABLE__: DesktopBridge['scriptTable'];

const bridge = {
  scriptTable:
    typeof __MINDROOM_SCRIPT_TABLE__ === 'undefined' ? undefined : __MINDROOM_SCRIPT_TABLE__,
  onShellEvent: (listener: (event: DesktopShellEvent) => void): (() => void) => {
    const handle = (_event: Electron.IpcRendererEvent, payload: DesktopShellEvent): void => {
      if (payload.type === 'desktop-access-status' && !hasDesktopAccess) return;
      if (payload.type === 'shell-approval-status' && !hasShellApproval) return;
      if (payload.type === 'meeting-capture') return; // Use the separate, gated SDK subscription.
      if ((payload.type === 'profiles-changed' || payload.type === 'open-profiles') && !hasProfiles)
        return;
      listener(payload);
    };
    ipcRenderer.on('desktop:shell-event', handle);
    return () => {
      ipcRenderer.removeListener('desktop:shell-event', handle);
    };
  },
  startSignIn: (request) => ipcRenderer.invoke('desktop:start-sign-in', request),
  openSignIn: (url) => ipcRenderer.invoke('desktop:open-sign-in', url),
  provisioningRequest: (request) => ipcRenderer.invoke('desktop:provisioning-request', request),
  showMainWindow: () => ipcRenderer.invoke('desktop:show-main-window'),
  setBadge: (count) => {
    void ipcRenderer.invoke('desktop:set-badge', count).catch(() => undefined);
  },
  prepareNotifications: () => {
    void ipcRenderer.invoke('desktop:prepare-notifications').catch(() => undefined);
  },
  setDebugMode: (enabled) => {
    void ipcRenderer.invoke('desktop:set-debug-mode', enabled).catch(() => undefined);
  },
  isWindowFocused: () => windowFocused,
  getPasteSource: (): DesktopPasteSource => {
    const event = trustedPaste;
    trustedPaste = undefined;
    if (!event?.isTrusted || event.eventPhase === Event.NONE) return 'none';
    const source: unknown = ipcRenderer.sendSync('desktop:paste-source');
    return source === 'code' || source === 'vscode' ? source : 'none';
  },
  screenShare: process.argv.includes('--mindroom-screen-share=1'),
  ...(process.argv.includes('--mindroom-copilot-capture=1')
    ? {
        copilotCapture: {
          nativeVideo: true,
          start: (request) =>
            navigator.userActivation.isActive
              ? ipcRenderer.invoke('desktop:copilot-start', request)
              : Promise.reject(new Error('User activation required')),
          openSettings: () =>
            navigator.userActivation.isActive
              ? ipcRenderer.invoke('desktop:copilot-settings')
              : Promise.reject(new Error('User activation required')),
          // Main returns only the approved mode and source kind, never a native source ID.
          ready: (id): ReturnType<CopilotCaptureBridge['ready']> =>
            ipcRenderer.invoke('desktop:copilot-ready', id),
          frame: (id) => ipcRenderer.invoke('desktop:copilot-frame', id),
          stop: (id) => ipcRenderer.invoke('desktop:copilot-stop', id),
          onStop(listener) {
            const receive = (_event: Electron.IpcRendererEvent, id: string, reason: CopilotStop) =>
              listener(id, reason);
            ipcRenderer.on('desktop:copilot-stopped', receive);
            return () => ipcRenderer.removeListener('desktop:copilot-stopped', receive);
          },
        },
      }
    : {}),
  customTitlebar: process.argv.includes('--mindroom-custom-titlebar=1'),
  ...(Number.isSafeInteger(titlebarControlsLeft) && titlebarControlsLeft > 0
    ? { titlebarControlsLeft }
    : {}),
  appUrl: {
    // A sign-in return never comes this way: main holds it until the listener below takes it.
    getLaunchUrl: () => Promise.resolve(undefined),
    addListener: (_eventName, listener) => {
      const take = (): void => {
        ipcRenderer
          .invoke('desktop:take-app-url')
          .then((res: DesktopResult<string | undefined>) => {
            if (res.ok && res.value) listener({ url: res.value });
          })
          .catch(() => undefined);
      };
      // Subscribe first, then take once: a return that came while no page listened waits in main.
      ipcRenderer.on('desktop:app-url', take);
      take();
      return Promise.resolve();
    },
  },
  ...(process.argv.includes('--mindroom-updater=1')
    ? {
        update: {
          status: async () => {
            const res = (await ipcRenderer.invoke('desktop:update-status')) as DesktopResult<{
              version?: string;
            }>;
            return res.ok ? res.value : {};
          },
          check: async () => {
            const res = (await ipcRenderer.invoke(
              'desktop:update-check'
            )) as DesktopResult<DesktopUpdateCheckResult>;
            return res.ok ? res.value : { outcome: 'error' as const };
          },
          install: () => unwrapVoid('desktop:update-install'),
        },
      }
    : {}),
  ...(process.argv.includes('--mindroom-quick-capture=1')
    ? {
        quickCapture: {
          hide: () => unwrapVoid('desktop:quick-capture-hide'),
          openScreenRecordingSettings: () => unwrapVoid('desktop:open-screen-recording-settings'),
          vibrancy: process.argv.includes('--mindroom-quick-capture-vibrancy=1'),
          ...(process.argv.includes('--mindroom-screenshot-helper=1')
            ? {
                captureScreenshot: (target: 'window' | 'screen') =>
                  ipcRenderer.invoke('desktop:quick-capture-screenshot', target),
              }
            : {}),
        },
      }
    : {}),
  ...(hasProfiles
    ? {
        profiles: {
          currentId: currentProfileId,
          list: () => ipcRenderer.invoke('desktop:profiles-list'),
          open: (id) => ipcRenderer.invoke('desktop:profiles-open', id),
          openAccount: (input) => ipcRenderer.invoke('desktop:profiles-open-account', input),
          reportAccount: (account) =>
            ipcRenderer.invoke('desktop:profiles-report-account', account),
          chooseImage: () => ipcRenderer.invoke('desktop:profiles-choose-image'),
          save: (input) => ipcRenderer.invoke('desktop:profiles-save', input),
          remove: (id) => ipcRenderer.invoke('desktop:profiles-remove', id),
        },
      }
    : {}),
  ...(hasDesktopAccess
    ? {
        liveDesktop: {
          request: (request) => ipcRenderer.invoke('desktop:live', request),
          listen: (listener) => {
            const handle = (_: Electron.IpcRendererEvent, event: LiveEvent) => listener(event);
            ipcRenderer.on('desktop:live-event', handle);
            return () => {
              ipcRenderer.removeListener('desktop:live-event', handle);
            };
          },
        },
        desktopAccess: {
          status: (...args) => ipcRenderer.invoke('desktop:access-status', ...args),
          beginSetup: (accountKey) => ipcRenderer.invoke('desktop:access-begin-setup', accountKey),
          login: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-login', request, accountKey),
          pair: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-pair', request, accountKey),
          abortSetup: (controllerKey, accountKey) =>
            ipcRenderer.invoke('desktop:access-abort-setup', controllerKey, accountKey),
          finishSetup: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-finish-setup', request, accountKey),
          updateLimits: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-update-limits', request, accountKey),
          removeController: (controllerKey, accountKey) =>
            ipcRenderer.invoke('desktop:access-remove-controller', controllerKey, accountKey),
          revokeAccount: (accountKey) =>
            ipcRenderer.invoke('desktop:access-revoke-account', accountKey),
          revokeAll: () => ipcRenderer.invoke('desktop:access-revoke-all'),
          requestPermission: (permission) =>
            ipcRenderer.invoke('desktop:access-request-permission', permission),
          checkDirectCapture: () => ipcRenderer.invoke('desktop:access-check-direct-capture'),
          relaunch: () => ipcRenderer.invoke('desktop:access-relaunch'),
          listInstalledApps: () => ipcRenderer.invoke('desktop:access-list-apps'),
          pickFolder: () => ipcRenderer.invoke('desktop:access-pick-folder'),
          killShellHandle: (handle, accountKey) =>
            ipcRenderer.invoke('desktop:access-kill-shell', handle, accountKey),
          setBrowserConfig: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-set-browser-config', request, accountKey),
          browserConnect: (accountKey) =>
            ipcRenderer.invoke('desktop:access-browser-connect', accountKey),
          browserDisconnect: (accountKey) =>
            ipcRenderer.invoke('desktop:access-browser-disconnect', accountKey),
          openBrowserExtensionDir: () => ipcRenderer.invoke('desktop:access-open-extension-dir'),
        },
      }
    : {}),
  ...(hasMeetingCapture
    ? {
        releaseMeetingCapture: (...args) => meetingInvoke<boolean>('release', ...args),
        meetingCapture: {
          getStatus: () => meetingInvoke<MeetingCaptureStatus>('status'),
          setWatcherConfig: (config) => meetingInvoke<MeetingCaptureStatus>('configure', config),
          pause: (id) => meetingInvoke<void>('pause', id),
          resume: (id) => meetingInvoke<void>('resume', id),
          stop: (id, silentEnd) =>
            meetingInvoke<void>('stop', id, ...(silentEnd ? [silentEnd] : [])),
          requestManualPrompt: (pid) => meetingInvoke<void>('prompt', pid),
          openPermissionSettings: (kind) => meetingInvoke<void>('settings', kind),
          updateCompletion: (id, stage) => meetingInvoke<void>('update-completion', id, stage),
          notifySaved: (id, summary) => meetingInvoke<void>('saved', id, summary),
          setInputDevice: (id, revision, deviceId) =>
            meetingInvoke<boolean>('set-input-device', id, revision, deviceId),
          subscribeInputDevices: (id, listener) => {
            const channel = 'desktop:meeting:devices';
            let live = true;
            let revision = 0;
            const deliver = (payload: MeetingInputDevices | null): void => {
              if (!live || payload?.sessionId !== id || payload.revision <= revision) return;
              revision = payload.revision;
              listener(payload);
            };
            const receive = (_event: Electron.IpcRendererEvent, payload: MeetingInputDevices) =>
              deliver(payload);
            ipcRenderer.on(channel, receive);
            void meetingInvoke<MeetingInputDevices | null>('devices', id)
              .then(deliver)
              .catch(() => undefined);
            return () => {
              live = false;
              ipcRenderer.removeListener(channel, receive);
            };
          },
          subscribeTelemetry: (id, listener) => {
            const channel = 'desktop:meeting:telemetry';
            let live = true;
            const receive = (
              _event: Electron.IpcRendererEvent,
              payload: MeetingCaptureTelemetry
            ): void => {
              if (live && payload.sessionId === id) listener(payload);
            };
            ipcRenderer.on(channel, receive);
            return () => {
              live = false;
              ipcRenderer.removeListener(channel, receive);
            };
          },
          subscribe: (listener: (event: MeetingCaptureEvent) => void) => {
            const receive = (
              _event: Electron.IpcRendererEvent,
              payload: DesktopShellEvent
            ): void => {
              if (payload.type === 'meeting-capture') listener(payload.event);
            };
            ipcRenderer.on('desktop:shell-event', receive);
            return () => {
              ipcRenderer.removeListener('desktop:shell-event', receive);
            };
          },
        },
      }
    : {}),
  ...(hasShellApproval
    ? {
        shellApproval: {
          status: () => ipcRenderer.invoke('desktop:shell-approval-status'),
          decideShell: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-decide-shell', request, accountKey),
        },
      }
    : {}),
} satisfies DesktopBridge;

contextBridge.exposeInMainWorld('mindroomDesktop', bridge);
