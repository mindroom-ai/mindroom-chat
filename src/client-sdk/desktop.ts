import type { MeetingCaptureHost } from '../app/lib/meetingCaptureTypes';
import { desktopBridge } from '../app/lib/nativeShell';

export { MEETING_CAPTURE_PENDING_EVENT } from '../app/lib/meetingCaptureTypes';
export type {
  ActiveMeetingSession,
  MeetingCaptureErrorCode,
  MeetingCaptureEvent,
  MeetingCaptureHost,
  MeetingCaptureStatus,
  MeetingDestinationOption,
  MeetingPermissionState,
  MeetingWatcherConfig,
} from '../app/lib/meetingCaptureTypes';

/** Passive capability lookup; does not start a helper or watch for meetings. */
export const useMeetingCaptureHost = (): MeetingCaptureHost | undefined =>
  desktopBridge()?.meetingCapture;
