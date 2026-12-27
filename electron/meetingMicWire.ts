// Shared only by the native meeting owner and its dedicated sandboxed preload.
export type MeetingMicRequest = {
  sessionId: string;
  routeId: string;
  generation: string;
  names: string[];
};
export type MeetingMicFrame = { hostTime: number; rate: number; samples: Float32Array };
export type MeetingMicEvent =
  { type: 'bound' | 'closed' | 'failed' } | { type: 'frame'; frame: MeetingMicFrame };

export const meetingMicChannels = {
  prepare: 'meeting-mic:prepare',
  open: 'meeting-mic:open',
  close: 'meeting-mic:close',
  clock: 'meeting-mic:clock',
  event: 'meeting-mic:event',
  frame: 'meeting-mic:frame',
} as const;

// Chromium can add a CoreAudio transport label or a USB vendor:product suffix.
// Compare whole names after removing only these known decorations, not menu ordinals.
export const browserMicName = (name: string): string =>
  name.normalize('NFC').replace(/ \((?:Built-in|[0-9a-f]{4}:[0-9a-f]{4})\)$/iu, '');

export const bindMeetingMic = (
  request: MeetingMicRequest,
  devices: readonly Pick<MediaDeviceInfo, 'kind' | 'label' | 'deviceId'>[]
): string | undefined => {
  const seen = new Set<string>();
  let match: string | undefined;
  const labels = request.names.map(browserMicName);
  for (const { kind, label, deviceId } of devices) {
    // Chromium exposes a separate default alias, not a stable hardware ID.
    if (kind !== 'audioinput' || deviceId === 'default' || deviceId === 'communications') continue;
    if (!deviceId || !label.trim() || seen.has(deviceId)) return undefined;
    seen.add(deviceId);
    if (!labels.includes(browserMicName(label))) continue;
    if (match) return undefined;
    match = deviceId;
  }
  return match;
};
