import { isRecord } from '../../src/app/lib/isRecord';
import type {
  ActiveMeetingSession,
  MeetingCaptureErrorCode,
  MeetingCaptureEvent,
  MeetingCaptureStatus,
  MeetingCaptureTelemetry,
  MeetingInputDevices,
  MeetingDestinationOption,
  MeetingPermissionState,
  MeetingWatcherConfig,
} from '../../src/app/lib/meetingCaptureTypes';

type Ended = Extract<MeetingCaptureEvent, { type: 'session-ended' }>;
export type PermissionKind = 'microphone' | 'system-audio';
export const permissionKind = (value: unknown): PermissionKind | undefined =>
  value === 'microphone' || value === 'system-audio' ? value : undefined;
export const meetingId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  Buffer.byteLength(value) <= 1024 &&
  !/[\p{Cc}\p{Cf}]/u.test(value);
export const meetingPid = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 1 && value <= 0x7fffffff;

const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);

// Private helper and capture document wire. Never forward this through chat IPC.
export type MeetingMicRequest = { sessionId: string; routeId: string; names: string[] };

export const meetingMicRequest = (
  frame: Record<string, unknown>
): MeetingMicRequest | undefined => {
  const { sessionId, routeId, names } = frame;
  if (
    !meetingId(sessionId) ||
    !uuid(routeId) ||
    !Array.isArray(names) ||
    names.length < 1 ||
    names.length > 4
  )
    return undefined;
  const labels = (names as unknown[]).filter(
    (name): name is string => meetingId(name) && name.trim() !== ''
  );
  if (
    labels.length !== names.length ||
    new Set(labels.map((name) => name.normalize('NFC'))).size !== labels.length
  )
    return undefined;
  return { sessionId, routeId, names: labels };
};

export const bindMeetingMic = (
  request: MeetingMicRequest,
  devices: readonly Pick<MediaDeviceInfo, 'kind' | 'label' | 'deviceId'>[]
): string | undefined => {
  const seen = new Set<string>();
  let match: string | undefined;
  const labels = request.names.map((name) => name.normalize('NFC'));
  for (const { kind, label, deviceId } of devices) {
    // Chromium exposes a separate default alias, not a stable hardware ID.
    if (kind !== 'audioinput' || deviceId === 'default' || deviceId === 'communications') continue;
    if (!deviceId || !label.trim() || seen.has(deviceId)) return undefined;
    seen.add(deviceId);
    if (!labels.includes(label.normalize('NFC'))) continue;
    if (match) return undefined;
    match = deviceId;
  }
  return match;
};

export const parseMeetingConfig = (input: unknown): MeetingWatcherConfig | undefined => {
  if (
    !isRecord(input) ||
    typeof input.enabled !== 'boolean' ||
    (input.observeOnly !== undefined && typeof input.observeOnly !== 'boolean') ||
    !Array.isArray(input.destinations) ||
    (input.destinations.length > 0 && !uuid(input.offerId)) ||
    (input.defaultDestinationId !== null && !meetingId(input.defaultDestinationId)) ||
    (input.ignoredBundleIds !== undefined && !Array.isArray(input.ignoredBundleIds))
  )
    return undefined;
  const destinations = new Map<string, MeetingDestinationOption>();
  for (const value of (input.destinations as unknown[]).slice(0, 100)) {
    if (destinations.size >= 20) break;
    if (
      !isRecord(value) ||
      !meetingId(value.id) ||
      typeof value.label !== 'string' ||
      (value.personal !== undefined && typeof value.personal !== 'boolean') ||
      destinations.has(value.id)
    )
      continue;
    const label = Array.from(
      value.label
        .slice(0, 512)
        .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
        .trim()
    )
      .slice(0, 80)
      .join('');
    if (label)
      destinations.set(value.id, {
        id: value.id,
        label,
        ...(value.personal !== undefined && { personal: value.personal }),
      });
  }
  const preferred = input.defaultDestinationId
    ? destinations.get(input.defaultDestinationId)
    : undefined;
  const ignored = Array.isArray(input.ignoredBundleIds)
    ? (input.ignoredBundleIds as unknown[])
    : [];
  return {
    enabled: input.enabled,
    ...(uuid(input.offerId) && { offerId: input.offerId }),
    ...(!input.enabled && input.observeOnly && { observeOnly: true }),
    destinations: [...destinations.values()],
    defaultDestinationId: preferred?.personal ? preferred.id : null,
    ignoredBundleIds: [
      ...new Set(
        ignored
          .slice(0, 100)
          .filter(
            (id): id is string =>
              typeof id === 'string' && id.length <= 255 && /^[A-Za-z0-9._-]+$/.test(id)
          )
      ),
    ],
  };
};

export const captureErrorCode = (value: unknown): MeetingCaptureErrorCode | undefined => {
  switch (value) {
    case 'UNSUPPORTED_PLATFORM':
    case 'UNSUPPORTED_MACOS_VERSION':
    case 'MICROPHONE_DENIED':
    case 'SYSTEM_AUDIO_DENIED':
    case 'APP_EXITED':
    case 'DEVICE_UNAVAILABLE':
    case 'HELPER_CRASHED':
    case 'CAPTURE_FAILED':
      return value;
    default:
      return undefined;
  }
};

const permission = (value: unknown): MeetingPermissionState => {
  switch (value) {
    case 'granted':
    case 'denied':
    case 'not-determined':
    case 'restricted':
      return value;
    default:
      return 'unknown';
  }
};
export const meetingPermissions = (
  value: unknown
): MeetingCaptureStatus['permissions'] | undefined =>
  isRecord(value)
    ? { microphone: permission(value.microphone), systemAudio: permission(value.systemAudio) }
    : undefined;

const time = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;

// A display label is not an opaque ID: preserve the joiners used in emoji and scripts,
// but strip control and bidi-formatting characters and keep it on one line.
const meetingAppName = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length > 1024) return undefined;
  const label = value
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, (c) => (c === '\u200c' || c === '\u200d' ? c : ' '))
    .replace(/\s+/gu, ' ')
    .trim();
  return /[^\s\u200c\u200d]/u.test(label) && Buffer.byteLength(label) <= 1024 ? label : undefined;
};

const revisionNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const inputDeviceCommand = ([sessionId, revision, deviceId, ...rest]: unknown[]) =>
  rest.length === 0 && meetingId(sessionId) && revisionNumber(revision) && uuid(deviceId)
    ? ([sessionId, revision, deviceId] as const)
    : undefined;

export const meetingInputDevices = (
  frame: Record<string, unknown>
): MeetingInputDevices | undefined => {
  const { sessionId, revision, running, selectedId, defaultId, suggestedId, devices: list } = frame;
  if (
    !meetingId(sessionId) ||
    !revisionNumber(revision) ||
    typeof running !== 'boolean' ||
    !Array.isArray(list) ||
    list.length > 32
  )
    return undefined;
  const devices: { id: string; label: string; bluetooth: boolean }[] = [];
  const ids = new Set<string>();
  for (const item of list as unknown[]) {
    if (
      !isRecord(item) ||
      !uuid(item.id) ||
      typeof item.bluetooth !== 'boolean' ||
      ids.has(item.id.toLowerCase())
    )
      return undefined;
    const label = meetingAppName(item.label);
    if (!label) return undefined;
    ids.add(item.id.toLowerCase());
    devices.push({
      id: item.id,
      bluetooth: item.bluetooth,
      label: Array.from(label).slice(0, 80).join(''),
    });
  }
  const reference = (value: unknown): value is string | null =>
    value === null || devices.some(({ id }) => id === value);
  if (
    !reference(selectedId) ||
    !reference(defaultId) ||
    !reference(suggestedId) ||
    (running && selectedId === null)
  )
    return undefined;
  return { sessionId, revision, running, selectedId, defaultId, suggestedId, devices };
};

const level = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

export const meetingTelemetry = (
  frame: Record<string, unknown>
): MeetingCaptureTelemetry | undefined => {
  const { sessionId, revision, micLevel, remoteLevel, micSilent, remoteSilent, checkSystemAudio } =
    frame;
  if (
    !meetingId(sessionId) ||
    !revisionNumber(revision) ||
    !level(micLevel) ||
    !level(remoteLevel) ||
    typeof micSilent !== 'boolean' ||
    typeof remoteSilent !== 'boolean' ||
    typeof checkSystemAudio !== 'boolean' ||
    (checkSystemAudio && !remoteSilent)
  )
    return undefined;
  return { sessionId, revision, micLevel, remoteLevel, micSilent, remoteSilent, checkSystemAudio };
};

export const startedSession = (
  frame: Record<string, unknown>
): ActiveMeetingSession | undefined => {
  const { offerId, sessionId, destinationId, bundleId, pid, startedAtMs } = frame;
  const appName = meetingAppName(frame.appName);
  if (
    !uuid(offerId) ||
    typeof frame.manual !== 'boolean' ||
    !meetingId(sessionId) ||
    !meetingId(destinationId) ||
    !meetingId(bundleId) ||
    !appName ||
    !meetingPid(pid) ||
    !time(startedAtMs)
  )
    return undefined;
  return { offerId, sessionId, destinationId, bundleId, appName, pid, startedAtMs, paused: false };
};

export const endReason = (value: unknown): Ended['reason'] | undefined => {
  switch (value) {
    case 'user-stop':
    case 'auto-end':
    case 'app-exited':
    case 'permission-revoked':
    case 'error':
      return value;
    default:
      return undefined;
  }
};

// Swift emits canonical RIFF/PCM, 16 kHz signed mono. Validate sizes, exact framing and duration
// before transferring to an account. A 25 s stretch is only 800,044 bytes with this format.
const readWav = (value: unknown, durationMs: number): Uint8Array | undefined => {
  const maxBytes = 900_000;
  if (
    typeof value !== 'string' ||
    value.length > Math.ceil(maxBytes / 3) * 4 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  )
    return undefined;
  const wav = Buffer.from(value, 'base64');
  if (
    wav.length < 44 ||
    wav.length > maxBytes ||
    wav.toString('base64') !== value ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.readUInt32LE(4) !== wav.length - 8 ||
    wav.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt32LE(24) !== 16000 ||
    wav.readUInt32LE(28) !== 32000 ||
    wav.readUInt16LE(32) !== 2 ||
    wav.readUInt16LE(34) !== 16 ||
    wav.toString('ascii', 36, 40) !== 'data' ||
    wav.readUInt32LE(40) !== wav.length - 44 ||
    wav.length % 2 !== 0 ||
    Math.floor((wav.length - 44) / 32) !== durationMs ||
    wav.length > 44 + 25 * 32000
  )
    return undefined;
  return Uint8Array.from(wav);
};

export const meetingStretch = (
  frame: Record<string, unknown>,
  active: ActiveMeetingSession
): Extract<MeetingCaptureEvent, { type: 'audio-stretch' }> | undefined => {
  const { source, startedAtMs, durationMs, wavBase64 } = frame;
  if (
    (source !== 'self' && source !== 'remote') ||
    !time(startedAtMs) ||
    startedAtMs < active.startedAtMs ||
    !time(durationMs) ||
    durationMs < 400 ||
    durationMs > 25_000
  )
    return undefined;
  const wav = readWav(wavBase64, durationMs);
  return wav
    ? { type: 'audio-stretch', sessionId: active.sessionId, source, startedAtMs, durationMs, wav }
    : undefined;
};

// Bound memory before parsing and discard the whole oversized frame, even across chunks.
export const readMeetingLines = (onLine: (line: Record<string, unknown>) => void) => {
  const maxBytes = 1_300_000;
  let bytes = 0;
  let parts: Buffer[] = [];
  return (chunk: Buffer): void => {
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(10, from);
      const end = newline < 0 ? chunk.length : newline;
      bytes = Math.min(maxBytes + 1, bytes + end - from);
      if (bytes > maxBytes) parts = [];
      else if (end > from) parts.push(chunk.subarray(from, end));
      if (newline < 0) break;
      if (bytes > 0 && bytes <= maxBytes) {
        let frame: unknown;
        try {
          frame = JSON.parse(Buffer.concat(parts, bytes).toString('utf8'));
        } catch {
          /* Ignore malformed frames. */
        }
        if (isRecord(frame)) onLine(frame);
      }
      bytes = 0;
      parts = [];
      from = newline + 1;
    }
  };
};
