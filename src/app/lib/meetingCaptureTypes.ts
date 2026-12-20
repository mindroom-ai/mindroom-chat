/** A cancelable window event: veto reload or shutdown during capture, audio upload or call leave. */
export const MEETING_CAPTURE_PENDING_EVENT = 'mindroom:meeting-capture-pending';

/** Asks the renderer's existing meeting transport, without waiting for Matrix delivery. */
export const meetingCapturePending = (): boolean =>
  typeof window !== 'undefined' &&
  !window.dispatchEvent(new Event(MEETING_CAPTURE_PENDING_EVENT, { cancelable: true }));

export type MeetingPermissionState =
  'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
export type MeetingCaptureErrorCode =
  | 'UNSUPPORTED_PLATFORM'
  | 'UNSUPPORTED_MACOS_VERSION'
  | 'MICROPHONE_DENIED'
  | 'SYSTEM_AUDIO_DENIED'
  | 'APP_EXITED'
  | 'DEVICE_UNAVAILABLE'
  | 'HELPER_CRASHED'
  | 'CAPTURE_FAILED';

export type MeetingDestinationOption = { id: string; label: string; personal?: boolean }; // max 20 items, label <= 80 chars

export type ActiveMeetingSession = {
  offerId: string;
  sessionId: string;
  appName: string;
  bundleId: string;
  pid: number;
  destinationId: string;
  startedAtMs: number;
  paused: boolean;
};

export type MeetingCaptureStatus = {
  supported: boolean;
  unsupportedReason?: 'unsupported-platform' | 'requires-macos-14.2' | 'helper-missing';
  watcherEnabled: boolean;
  permissions: { microphone: MeetingPermissionState; systemAudio: MeetingPermissionState };
  activeSession: ActiveMeetingSession | null;
};

export type MeetingWatcherConfig = {
  offerId?: string; // Required for a nonempty offer.
  enabled: boolean;
  observeOnly?: boolean;
  ignoredBundleIds?: readonly string[];
  destinations: readonly MeetingDestinationOption[];
  defaultDestinationId: string | null;
};

export type MeetingCaptureEvent =
  | { type: 'status'; status: MeetingCaptureStatus }
  | { type: 'prompt-dismissed'; offerId: string; errorCode?: MeetingCaptureErrorCode }
  | { type: 'session-started'; session: ActiveMeetingSession }
  | { type: 'session-stopping'; sessionId: string }
  | { type: 'session-paused'; sessionId: string; paused: boolean; discardedSpeech?: true }
  | {
      type: 'audio-stretch';
      sessionId: string;
      source: 'self' | 'remote';
      startedAtMs: number;
      durationMs: number;
      wav: Uint8Array;
    }
  | {
      type: 'session-ended';
      sessionId: string;
      reason:
        'user-stop' | 'auto-end' | 'app-exited' | 'permission-revoked' | 'error' | 'helper-crashed';
      errorCode?: MeetingCaptureErrorCode;
    }
  | { type: 'open-destination'; roomId: string; threadId?: string };

export type MeetingInputDevices = {
  sessionId: string;
  revision: number;
  running: boolean;
  selectedId: string | null;
  defaultId: string | null;
  suggestedId: string | null;
  devices: readonly { id: string; label: string; bluetooth: boolean }[];
};

export type MeetingCaptureTelemetry = {
  sessionId: string;
  revision: number;
  micLevel: number;
  remoteLevel: number;
  micSilent: boolean;
  remoteSilent: boolean;
  checkSystemAudio: boolean;
};

export type MeetingCompletionStage = 'preparing' | 'empty' | 'failed' | 'unconfirmed';

export type MeetingCaptureHost = {
  getStatus: () => Promise<MeetingCaptureStatus>;
  setWatcherConfig: (config: MeetingWatcherConfig) => Promise<MeetingCaptureStatus>;
  pause: (sessionId: string) => Promise<void>;
  resume: (sessionId: string) => Promise<void>;
  stop: (sessionId: string, silentEnd?: true) => Promise<void>;
  requestManualPrompt: (pid?: number) => Promise<void>;
  openPermissionSettings: (kind: 'microphone' | 'system-audio') => Promise<void>;
  updateCompletion?: (sessionId: string, stage: MeetingCompletionStage) => Promise<void>;
  notifySaved: (
    sessionId: string,
    summary: { destinationLabel: string; roomId: string; eventId?: string; partial?: true }
  ) => Promise<void>;
  subscribeInputDevices?: (
    sessionId: string,
    listener: (v: MeetingInputDevices) => void
  ) => () => void;
  subscribeTelemetry?: (
    sessionId: string,
    listener: (v: MeetingCaptureTelemetry) => void
  ) => () => void;
  setInputDevice?: (sessionId: string, revision: number, deviceId: string) => Promise<boolean>;
  subscribe: (listener: (event: MeetingCaptureEvent) => void) => () => void;
};
