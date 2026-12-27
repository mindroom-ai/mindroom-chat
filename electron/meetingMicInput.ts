import { bindMeetingMic, type MeetingMicRequest } from './meetingMicWire';

type MicDevices = Pick<MediaDevices, 'enumerateDevices' | 'getUserMedia'>;

export const matchMeetingMic = async (devices: MicDevices, request: MeetingMicRequest) =>
  bindMeetingMic(request, await devices.enumerateDevices());

export async function acquireMeetingMic(
  devices: MicDevices,
  request: MeetingMicRequest,
  signal: AbortSignal,
  authorizedInput?: string
): Promise<MediaStreamTrack> {
  const exact = await matchMeetingMic(devices, request);
  signal.throwIfAborted();
  if (!exact || (authorizedInput !== undefined && exact !== authorizedInput))
    throw new Error('Meeting microphone binding changed');
  const stream = await devices.getUserMedia({
    audio: {
      deviceId: { exact },
      echoCancellation: { ideal: 'all' },
      autoGainControl: false,
      channelCount: { ideal: 1 },
    },
    video: false,
  });
  try {
    const track = stream.getAudioTracks()[0];
    const settings = track?.getSettings();
    if (
      !track ||
      settings?.deviceId !== exact ||
      settings.echoCancellation !== 'all' ||
      settings.autoGainControl !== false ||
      (await matchMeetingMic(devices, request)) !== exact
    )
      throw new Error('Meeting microphone settings or binding changed');
    signal.throwIfAborted();
    return track;
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    throw error;
  }
}

// AudioData.timestamp is page-relative microseconds in bundled Chromium, not Mach ticks.
export function calibrateMeetingMicClock(readHost: () => unknown, now = () => performance.now()) {
  let best = 10; // Reject calibration if every round trip exceeds 10 ms.
  let offset: number | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = now();
    const host = readHost();
    const after = now();
    if (typeof host === 'number' && Number.isFinite(host) && host > 0 && after - before < best) {
      best = after - before;
      offset = host - (before + after) / 2000;
    }
  }
  return offset;
}
