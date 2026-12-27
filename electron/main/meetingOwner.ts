import { createMeetingCapture, type MeetingCaptureManager } from './meetingCapture';
import { createMeetingChromiumMic } from './meetingChromiumMic';
import {
  meetingTransportPending,
  registerMeetingCaptureHandlers,
  sendMeetingCaptureEvent,
  watchMeetingOwner,
} from './meetingCaptureIpc';

type Options = {
  isPrimaryProfile: boolean;
  isTest: boolean;
  mainOwners: () => readonly Electron.WebContents[];
  openSettings: (url: string) => Promise<void>;
  focus: () => void;
  isQuitting: () => boolean;
  warn: (options: Electron.MessageBoxOptions) => Promise<Electron.MessageBoxReturnValue>;
};

export function createMeetingOwner(options: Options) {
  const { mainOwners, isQuitting } = options;
  let capture: MeetingCaptureManager | undefined;
  const blocked = new WeakSet<Electron.WebContents>();
  // Only an owner that received an end event could still be draining after native capture stops.
  const history = new WeakSet<Electron.WebContents>();
  const possibleDrainOwner = () => mainOwners().find((owner) => history.has(owner));
  const active = () => capture?.status().activeSession;
  const capturePending = async (): Promise<boolean> =>
    Boolean(active()) || (await meetingTransportPending(possibleDrainOwner())) || Boolean(active());

  // A new capture may start and end within a single probe or warning. Its drain is not the
  // work that was checked. Likewise, a replacement document can reuse the same main-frame object.
  let revision = 0;
  const releaseOwner = (owner: Electron.WebContents) => {
    revision += 1;
    blocked.add(owner);
    history.delete(owner);
    capture?.release();
  };
  const pinCheck = (owner = mainOwners()[0]) => {
    const frame = owner?.mainFrame;
    const checked = revision;
    return () =>
      checked === revision &&
      owner === mainOwners()[0] &&
      (!owner || (!owner.isDestroyed() && owner.mainFrame === frame));
  };
  const releaseIdle = async (owner = mainOwners()[0]): Promise<boolean> => {
    if (!owner || !capture || blocked.has(owner)) return true;
    if (owner.isDestroyed()) return false;
    const unchanged = pinCheck(owner);
    if ((await capturePending()) || !unchanged() || isQuitting() || active()) return false;
    releaseOwner(owner);
    return true;
  };

  let confirming = false;
  const confirmQuit = async (): Promise<boolean> => {
    if (confirming) return false;
    confirming = true;
    try {
      const session = active();
      const unchanged = pinCheck();
      if (!session && !(await capturePending())) return unchanged() && !active();
      if (!unchanged()) return false;
      // A native warning works even if Stop came from the helper and the page had no user gesture.
      const { response } = await options.warn({
        type: 'warning',
        message: 'Meeting transcription is still in progress.',
        detail:
          'Quitting now can discard unsaved audio. Cancel, then stop any active transcription and wait for it to finish.',
        buttons: ['Cancel', 'Quit Anyway'],
        defaultId: 0,
        cancelId: 0,
      });
      const current = active();
      return (
        response === 1 && unchanged() && (!current || current.sessionId === session?.sessionId)
      );
    } catch {
      return false;
    } finally {
      confirming = false;
    }
  };

  return {
    initialize(directory: string, systemVersion: string, iconPath: string): boolean {
      // Only the primary profile owns the system-wide watcher. Creating the manager is passive.
      if (!options.isPrimaryProfile || options.isTest) return false;
      capture = createMeetingCapture(
        directory,
        systemVersion,
        {
          openSettings: options.openSettings,
          focus: options.focus,
          prepareMic: createMeetingChromiumMic(),
          emit: (event) => {
            if (event.type === 'session-started') revision += 1;
            const owner = mainOwners().find((candidate) => !blocked.has(candidate));
            if (owner && event.type === 'session-ended') history.add(owner);
            sendMeetingCaptureEvent(owner, event);
          },
        },
        iconPath
      );
      registerMeetingCaptureHandlers(mainOwners, capture, releaseOwner, releaseIdle, blocked);
      return true;
    },
    watch: (owner: Electron.WebContents) => {
      if (capture) watchMeetingOwner(owner, releaseOwner, (ready) => blocked.delete(ready));
    },
    needsQuitCheck: () => Boolean(active() || possibleDrainOwner()),
    capturePending,
    releaseIdle,
    confirmQuit,
    // Quit remains vetoable until teardown. Owner destruction may have already released capture.
    release: () => capture?.release(),
  };
}
