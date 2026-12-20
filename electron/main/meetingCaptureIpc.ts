import { isRecord } from '../../src/app/lib/isRecord';
import {
  MEETING_CAPTURE_PENDING_EVENT,
  type MeetingCaptureEvent,
  type MeetingCaptureHost,
} from '../../src/app/lib/meetingCaptureTypes';
import { isShellApprovalUrl } from './bundleProtocol';
import { handle, isAuthorized } from './ipc';
import type { MeetingCaptureManager } from './meetingCapture';
import {
  inputDeviceCommand,
  meetingId,
  meetingPid,
  parseMeetingConfig,
  permissionKind,
} from './meetingCaptureWire';

export const MEETING_SHUTDOWN_BLOCKED = {
  ok: false,
  code: 'MEETING_IN_PROGRESS',
  message: 'Finish meeting transcription, then try again.',
} as const;

/** One read of the renderer's live transport state, not its Matrix delivery status. */
export const meetingTransportPending = async (owner?: Electron.WebContents): Promise<boolean> => {
  if (!owner || owner.isDestroyed()) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const frame = owner.mainFrame;
    if (
      !isAuthorized({ sender: owner, senderFrame: frame }, owner) ||
      isShellApprovalUrl(frame.url)
    )
      return false;
    const allowed = await Promise.race<unknown>([
      frame.executeJavaScript(
        `dispatchEvent(new Event(${JSON.stringify(MEETING_CAPTURE_PENDING_EVENT)}, { cancelable: true }))`
      ),
      new Promise((resolve) => {
        // Do not wait for renderer recovery or for the drain itself.
        timer = setTimeout(() => resolve(false), 300);
      }),
    ]);
    return allowed !== true;
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
};

export const sendMeetingCaptureEvent = (
  owner: Electron.WebContents | undefined,
  event: MeetingCaptureEvent
): void => {
  if (!owner || owner.isDestroyed()) return;
  const senderFrame = owner.mainFrame;
  if (isAuthorized({ sender: owner, senderFrame }, owner) && !isShellApprovalUrl(senderFrame.url)) {
    senderFrame.send('desktop:shell-event', { type: 'meeting-capture', event });
  }
};

/** Release on document/account lifecycle edges, never on minimize or same-document routing. */
export const watchMeetingOwner = (
  contents: Electron.WebContents,
  release: (contents: Electron.WebContents) => void,
  ready: (contents: Electron.WebContents) => void
): void => {
  contents.on('did-navigate', () => {
    release(contents);
    ready(contents);
  });
  contents.on('render-process-gone', () => release(contents));
  contents.once('destroyed', () => release(contents));
};

export const registerMeetingCaptureHandlers = (
  owners: () => readonly Electron.WebContents[],
  capture: MeetingCaptureManager,
  onRelease: (owner: Electron.WebContents) => void,
  releaseIdleMeeting: (owner: Electron.WebContents) => Promise<boolean>,
  blocked: WeakSet<Electron.WebContents>
): void => {
  const mainOwners = () =>
    owners().filter((owner) => !owner.isDestroyed() && !isShellApprovalUrl(owner.mainFrame.url));
  const allowed = () => mainOwners().filter((owner) => !blocked.has(owner));
  const push = (channel: 'devices' | 'telemetry', value: unknown): void => {
    try {
      const [owner, extra] = allowed();
      if (!owner || extra) return;
      const senderFrame = owner.mainFrame;
      if (
        isAuthorized({ sender: owner, senderFrame }, owner) &&
        !isShellApprovalUrl(senderFrame.url)
      )
        senderFrame.send(`desktop:meeting:${channel}`, value);
    } catch {
      // The frame may have navigated or been destroyed during dispatch.
    }
  };
  capture.setLiveSink({
    devices: (v) => push('devices', v),
    telemetry: (v) => push('telemetry', v),
  });
  const register = <A, T>(
    method: string,
    parse: (args: unknown[]) => A | undefined,
    run: (value: A, owner: Electron.WebContents) => T | Promise<T>,
    candidates = allowed
  ) =>
    handle(`desktop:meeting:${method}`, candidates, parse, async (value, owner) => ({
      ok: true,
      value: await run(value, owner),
    }));
  const noArgs = (args: unknown[]) => (args.length === 0 ? true : undefined);
  register('status', noArgs, () => capture.status());
  register(
    'configure',
    ([value, ...rest]) => (rest.length === 0 ? parseMeetingConfig(value) : undefined),
    (config) => capture.configure(config)
  );
  for (const method of ['pause', 'resume'] as const) {
    register(
      method,
      ([id, ...rest]) => (rest.length === 0 && meetingId(id) ? id : undefined),
      (id) => capture.control(method, id)
    );
  }
  register(
    'stop',
    ([id, ...rest]): Parameters<MeetingCaptureHost['stop']> | undefined =>
      meetingId(id) && (!rest.length || (rest.length === 1 && rest[0] === true))
        ? [id, rest.length ? true : undefined]
        : undefined,
    ([id, silentEnd]) => capture.control('stop', id, silentEnd)
  );
  register(
    'devices',
    ([id, ...rest]) => (rest.length === 0 && meetingId(id) ? id : undefined),
    (id) => capture.inputDevices(id)
  );
  register('set-input-device', inputDeviceCommand, ([id, revision, deviceId]) =>
    capture.setInputDevice(id, revision, deviceId)
  );
  register(
    'prompt',
    (args) => {
      if (args.length === 0 || (args.length === 1 && args[0] === undefined)) return null;
      return args.length === 1 && meetingPid(args[0]) ? args[0] : undefined;
    },
    (pid) => capture.prompt(pid ?? undefined)
  );
  register(
    'settings',
    ([kind, ...rest]) => (rest.length === 0 ? permissionKind(kind) : undefined),
    (kind) => capture.openPermissionSettings(kind)
  );
  register(
    'update-completion',
    ([id, stage, ...rest]): Parameters<MeetingCaptureManager['updateCompletion']> | undefined =>
      !rest.length &&
      meetingId(id) &&
      (stage === 'preparing' || stage === 'empty' || stage === 'failed' || stage === 'unconfirmed')
        ? [id, stage]
        : undefined,
    ([id, stage]) => capture.updateCompletion(id, stage)
  );
  register(
    'saved',
    ([id, summary, ...rest]): Parameters<MeetingCaptureHost['notifySaved']> | undefined => {
      if (
        rest.length ||
        !meetingId(id) ||
        !isRecord(summary) ||
        !meetingId(summary.roomId) ||
        (summary.eventId !== undefined && !meetingId(summary.eventId)) ||
        (summary.partial !== undefined && summary.partial !== true)
      )
        return undefined;
      return [
        id,
        {
          roomId: summary.roomId,
          destinationLabel: '',
          ...(summary.eventId ? { eventId: summary.eventId } : {}),
          ...(summary.partial && { partial: true }),
        },
      ];
    },
    ([id, summary]) => capture.notifySaved(id, summary)
  );
  register(
    'release',
    (args) => {
      if (args.length === 0) return 'release';
      return args.length === 1 && args[0] === 'if-idle' ? 'if-idle' : undefined;
    },
    async (mode, owner) => {
      if (blocked.has(owner)) return true; // Retrying a teardown must not rearm the owner.
      if (mode === 'if-idle') return releaseIdleMeeting(owner);
      onRelease(owner);
      return true;
    },
    mainOwners
  );
};
