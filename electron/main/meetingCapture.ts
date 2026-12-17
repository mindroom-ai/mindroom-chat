import type { EventEmitter } from 'node:events';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';
import type {
  ActiveMeetingSession,
  MeetingCaptureEvent,
  MeetingCaptureHost,
  MeetingCaptureStatus,
  MeetingCaptureTelemetry,
  MeetingInputDevices,
  MeetingDestinationOption,
  MeetingWatcherConfig,
} from '../../src/app/lib/meetingCaptureTypes';
import {
  captureErrorCode,
  endReason,
  meetingId,
  meetingHoldingMs,
  meetingInputDevices,
  meetingTelemetry,
  meetingPermissions,
  meetingStretch,
  permissionKind,
  readMeetingLines,
  startedSession,
  type PermissionKind,
} from './meetingCaptureWire';

const emptyConfig: MeetingWatcherConfig = {
  enabled: false,
  destinations: [],
  defaultDestinationId: null,
};
const unknownPermissions: MeetingCaptureStatus['permissions'] = {
  microphone: 'unknown',
  systemAudio: 'unknown',
};
const quitGraceMs = 750;
const maxCommandFrameBytes = 65_536 + 1; // Native MeetingCommand.maxBytes plus newline.
const savedLimit = 16; // Matches the native helper's bounded ended-session list.

export const meetingUnsupportedReason = (
  platform: NodeJS.Platform,
  version: string,
  available: boolean
): MeetingCaptureStatus['unsupportedReason'] => {
  if (platform !== 'darwin') return 'unsupported-platform';
  const [major = 0, minor = 0] = version.split('.').map(Number);
  if (!(major > 14 || (major === 14 && minor >= 2))) return 'requires-macos-14.2';
  return available ? undefined : 'helper-missing';
};

type Options = {
  spawn: () => Pick<EventEmitter, 'on' | 'once'> & {
    kill: (signal: NodeJS.Signals) => boolean;
    stdin: Writable;
    stdout: NodeJS.ReadableStream;
  };
  openSettings: (url: string) => Promise<void>;
  focus: () => void;
  emit: (event: MeetingCaptureEvent) => void;
};
type Helper = ReturnType<Options['spawn']>;

export const createMeetingCapture = (
  directory: string,
  version: string,
  options: Omit<Options, 'spawn'>
): MeetingCaptureManager => {
  const binary = path.join(directory, 'mindroom-meeting-helper');
  let exists = false;
  if (process.platform === 'darwin') {
    try {
      accessSync(binary, constants.X_OK);
      exists = true;
    } catch {
      /* Local or older build. */
    }
  }
  return new MeetingCaptureManager(meetingUnsupportedReason(process.platform, version, exists), {
    ...options,
    spawn: () => spawn(binary, [String(process.pid)], { stdio: ['pipe', 'pipe', 'ignore'] }),
  });
};

type LiveSink = {
  devices: (value: MeetingInputDevices) => void;
  telemetry: (value: MeetingCaptureTelemetry) => void;
};

export class MeetingCaptureManager {
  private helper: Helper | undefined;
  private config = emptyConfig;
  private helperSupportsDiscard?: boolean;
  private permissions = unknownPermissions;
  private active: (ActiveMeetingSession & { holdingUntil?: number }) | null = null;
  private destination: MeetingDestinationOption | undefined;
  private saved = new Map<string, { destination: MeetingDestinationOption; eventId?: string }>();
  private discarding = false;
  private stopping = false;
  private liveSink?: LiveSink;
  private devices?: MeetingInputDevices;
  private revision = 0;
  private pendingMeter?: { child: Helper; value: MeetingCaptureTelemetry };
  private dispatchPending = false;

  constructor(
    private readonly reason: MeetingCaptureStatus['unsupportedReason'],
    private readonly io: Options
  ) {}

  status(): MeetingCaptureStatus {
    let activeSession: ActiveMeetingSession | null = null;
    if (this.active) {
      const { holdingUntil, ...session } = this.active;
      activeSession =
        holdingUntil === undefined
          ? session
          : {
              ...session,
              holdingRemainingMs: Math.max(0, Math.ceil(holdingUntil - performance.now())),
            };
    }
    return {
      supported: this.reason === undefined,
      ...(this.reason ? { unsupportedReason: this.reason } : {}),
      watcherEnabled: this.helper !== undefined && this.config.enabled,
      permissions: this.permissions,
      activeSession,
    };
  }

  configure(next: MeetingWatcherConfig): MeetingCaptureStatus {
    if (this.reason) return this.status();
    if (next.destinations.length === 0) {
      this.releaseHelper('user-stop');
      return this.status();
    }
    this.config = next;
    if (!this.helper && next.enabled) this.start();
    else if (this.helper) {
      const child = this.helper;
      const active = this.active;
      const choice = next.destinations.find(({ id }) => id === active?.destinationId);
      if (
        active &&
        (active.offerId !== next.offerId ||
          (active.privacyWindowMs !== undefined &&
            (!next.supportsPrivacyHold ||
              !choice ||
              choice.label !== this.destination?.label ||
              choice.personal !== this.destination?.personal ||
              next.ignoredBundleIds?.includes(active.bundleId))))
      ) {
        this.discarding = true;
        this.control('discardAndEnd', active.sessionId);
      }
      if (this.helper !== child) return this.status(); // A replacement child already received its config.
      this.sendConfig();
    }
    return this.publishStatus();
  }

  prompt(pid?: number): void {
    const { offerId, enabled } = this.config;
    if (this.reason || !offerId || enabled) return;
    if (!this.helper) this.start();
    if (!this.helper) {
      this.io.emit({ type: 'prompt-dismissed', offerId, errorCode: 'HELPER_CRASHED' });
      return;
    }
    this.write({ type: 'prompt-manual', pid: pid ?? null });
  }

  control(type: 'pause' | 'resume' | 'stop' | 'discardAndEnd', sessionId: string): void {
    if (this.active?.sessionId !== sessionId) return;
    if (this.stopping && (type === 'resume' || type === 'stop')) return;
    if (type === 'stop' || type === 'discardAndEnd') {
      this.stopping = true;
      this.clearLive();
    }
    if (type === 'discardAndEnd') this.discardAndEnd(sessionId);
    else this.write({ type, sessionId });
  }

  private discardAndEnd(sessionId: string): boolean {
    if (this.helperSupportsDiscard !== false)
      return this.write({ type: 'discardAndEnd', sessionId });
    // Retire an older helper instead of sending Stop. Keep the current offer, not the stale assent.
    this.releaseHelper('user-stop', this.config);
    return false;
  }

  setLiveSink(sink: LiveSink): void {
    this.liveSink = sink;
  }

  private sideAllowed(sessionId: string): boolean {
    return (
      !!this.helper &&
      this.active?.sessionId === sessionId &&
      this.active.offerId === this.config.offerId &&
      !this.active.paused &&
      !this.discarding &&
      !this.stopping
    );
  }

  inputDevices(sessionId: string): MeetingInputDevices | null {
    return this.sideAllowed(sessionId) ? (this.devices ?? null) : null;
  }

  setInputDevice(sessionId: string, revision: number, deviceId: string): boolean {
    const devices = this.inputDevices(sessionId);
    return (
      !!devices?.running &&
      devices.revision === revision &&
      devices.devices.some(({ id }) => id === deviceId) &&
      this.write({ type: 'set-input-device', sessionId, revision, deviceId })
    );
  }

  private clearLive(resetRevision = false): void {
    this.devices = undefined;
    this.pendingMeter = undefined;
    if (resetRevision) this.revision = 0;
  }

  private receiveLive(frame: Record<string, unknown>, sessionId: string): void {
    const child = this.helper;
    if (!child || !this.sideAllowed(sessionId)) return;
    if (frame.type === 'input-devices') {
      const value = meetingInputDevices(frame);
      if (!value || value.revision <= this.revision) return;
      this.revision = value.revision;
      this.devices = value;
      this.pendingMeter = undefined;
      this.liveSink?.devices(value);
      return;
    }
    if (this.active?.privacyWindowMs !== undefined) return;
    const value = meetingTelemetry(frame);
    if (!value || !this.devices?.running || this.devices.revision !== value.revision) return;
    this.pendingMeter = { child, value };
    if (this.dispatchPending) return;
    this.dispatchPending = true;
    queueMicrotask(() => {
      this.dispatchPending = false;
      const meter = this.pendingMeter;
      this.pendingMeter = undefined;
      if (
        meter &&
        this.helper === meter.child &&
        this.sideAllowed(meter.value.sessionId) &&
        this.devices?.running &&
        this.devices.revision === meter.value.revision
      )
        this.liveSink?.telemetry(meter.value);
    });
  }

  async openPermissionSettings(kind: PermissionKind): Promise<void> {
    if (this.reason) return;
    const pane = kind === 'microphone' ? 'Privacy_Microphone' : 'Privacy_AudioCapture';
    await this.io.openSettings(`x-apple.systempreferences:com.apple.preference.security?${pane}`);
  }

  notifySaved(sessionId: string, summary: Parameters<MeetingCaptureHost['notifySaved']>[1]): void {
    const saved = this.saved.get(sessionId);
    if (!saved || saved.destination.id !== summary.roomId) return;
    if (summary.eventId !== undefined) saved.eventId = summary.eventId;
    this.write({
      type: 'notify-saved',
      sessionId,
      roomId: saved.destination.id,
      destinationLabel: saved.destination.label,
      eventId: summary.eventId ?? null,
    });
  }

  release(): void {
    this.releaseHelper();
  }

  private releaseHelper(
    reason?: 'user-stop' | 'helper-crashed',
    replacement: MeetingWatcherConfig = emptyConfig
  ): void {
    const wasLive = this.config !== emptyConfig || this.helper !== undefined;
    const sessionId = this.active?.sessionId;
    const { offerId } = this.config;
    this.clear();
    this.config = replacement;
    if (sessionId && reason)
      this.io.emit({
        type: 'session-ended',
        sessionId,
        reason,
        ...(reason === 'helper-crashed' ? { errorCode: 'HELPER_CRASHED' } : {}),
      });
    if (!sessionId && offerId && reason === 'helper-crashed')
      this.io.emit({ type: 'prompt-dismissed', offerId, errorCode: 'HELPER_CRASHED' });
    if (replacement.enabled) this.start();
    if (wasLive) this.publishStatus();
  }

  private clear(): void {
    const child = this.helper;
    this.helperSupportsDiscard = undefined;
    this.helper = undefined; // Invalidate callbacks immediately, not when the process exits.
    this.config = emptyConfig;
    this.active = null;
    this.destination = undefined;
    this.saved.clear();
    this.clearLive(true);
    this.stopping = false;
    this.discarding = false;
    this.permissions = unknownPermissions;
    if (child) {
      const timer = setTimeout(() => child.kill('SIGKILL'), quitGraceMs).unref();
      child.once('close', () => clearTimeout(timer));
      child.stdin.end('{"type":"quit"}\n');
    }
  }

  private publishStatus(): MeetingCaptureStatus {
    const status = this.status();
    this.io.emit({ type: 'status', status });
    return status;
  }

  private start(): void {
    let child: Helper;
    try {
      child = this.io.spawn();
    } catch {
      this.clear();
      return;
    }
    this.helper = child;
    const fail = (): void => {
      if (this.helper === child) this.releaseHelper('helper-crashed');
    };
    const read = readMeetingLines((frame) => {
      if (this.helper === child) this.receive(frame, fail);
    });
    child.stdout.on('data', read);
    child.stdout.on('error', fail);
    child.stdin.on('error', fail);
    child.once('error', fail);
    // Wait for stdout to drain; a normal exit may still have a final session-ended frame in flight.
    child.once('close', fail);
    this.sendConfig();
  }

  private sendConfig(): void {
    const {
      enabled,
      offerId,
      observeOnly,
      supportsPrivacyHold,
      destinations,
      defaultDestinationId,
      ignoredBundleIds = [],
    } = this.config;
    this.write({
      type: 'configure',
      watcherEnabled: enabled,
      offerId,
      observeOnly,
      supportsPrivacyHold,
      destinations,
      defaultDestinationId,
      ignoredBundleIds,
    });
  }

  private write(command: object): boolean {
    const input = this.helper?.stdin;
    if (!input) return false;
    const frame = `${JSON.stringify(command)}\n`;
    const bytes = Buffer.byteLength(frame);
    // Allow one full command frame beyond Node's backpressure threshold.
    if (
      !input.writable ||
      bytes > maxCommandFrameBytes ||
      input.writableLength + bytes > input.writableHighWaterMark + maxCommandFrameBytes
    ) {
      this.releaseHelper('helper-crashed');
      return false;
    }
    input.write(frame);
    return true;
  }

  private receive(frame: Record<string, unknown>, fail: () => void): void {
    switch (frame.type) {
      case 'status': {
        if (frame.supported === false) {
          this.release();
          return;
        }
        const permissions = meetingPermissions(frame.permissions);
        if (permissions) {
          this.helperSupportsDiscard = frame.supportsPrivacyHold === true;
          this.permissions = permissions;
          this.publishStatus();
        }
        return;
      }
      case 'prompt-dismissed':
      case 'capture-error': {
        const { offerId } = this.config;
        if (!offerId || frame.offerId !== offerId) return;
        const code = captureErrorCode(frame.errorCode);
        if (code === 'MICROPHONE_DENIED')
          this.permissions = { ...this.permissions, microphone: 'denied' };
        else if (code === 'SYSTEM_AUDIO_DENIED')
          this.permissions = { ...this.permissions, systemAudio: 'denied' };
        if (frame.type === 'capture-error') this.publishStatus();
        if (code || frame.type === 'prompt-dismissed')
          this.io.emit({ type: 'prompt-dismissed', offerId, ...(code && { errorCode: code }) });
        return;
      }
      case 'session-started': {
        const started = startedSession(frame);
        if (!started) return fail();
        if (started.offerId !== this.config.offerId) {
          if (started.sessionId !== this.active?.sessionId) this.discardAndEnd(started.sessionId);
          return;
        }
        if (this.active) return fail(); // Never leave a second capture running untracked.
        const destination = this.config.destinations.find(({ id }) => id === started.destinationId);
        if (
          !destination ||
          frame.manual === this.config.enabled ||
          (started.privacyWindowMs !== undefined && !this.config.supportsPrivacyHold) ||
          this.config.ignoredBundleIds?.includes(started.bundleId)
        ) {
          // Native consumed its prompt, but this rejected start never reaches the owner.
          if (this.discardAndEnd(started.sessionId) && this.config.enabled) this.sendConfig();
          return;
        }
        this.clearLive(true);
        this.stopping = false;
        this.active = started;
        this.destination = destination;
        this.io.emit({ type: 'session-started', session: started });
        return;
      }
      case 'open-settings': {
        const kind = permissionKind(frame.kind);
        if (kind) void this.openPermissionSettings(kind).catch(() => undefined);
        return;
      }
      case 'open-destination': {
        if (!meetingId(frame.roomId)) return;
        const threadId = meetingId(frame.threadId) ? frame.threadId : undefined;
        const live =
          this.active?.destinationId === frame.roomId && threadId === undefined && !this.discarding;
        const saved = [...this.saved.values()].some(
          (entry) => entry.destination.id === frame.roomId && entry.eventId === threadId
        );
        if (!live && !saved) return;
        this.io.focus();
        this.io.emit({
          type: 'open-destination',
          roomId: frame.roomId,
          ...(threadId ? { threadId } : {}),
        });
        return;
      }
      default:
        break;
    }
    const active = this.active;
    if (!active || frame.sessionId !== active.sessionId) return;
    if (frame.type === 'input-devices' || frame.type === 'telemetry') {
      this.receiveLive(frame, active.sessionId);
    } else if (frame.type === 'session-holding') {
      const remainingMs = meetingHoldingMs(frame.remainingMs);
      if (
        remainingMs === undefined ||
        !active.privacyWindowMs ||
        active.paused ||
        active.holdingUntil !== undefined ||
        this.discarding
      )
        return;
      this.stopping = true;
      this.clearLive();
      this.active = { ...active, holdingUntil: performance.now() + remainingMs };
      this.io.emit({ type: 'session-holding', sessionId: active.sessionId, remainingMs });
    } else if (frame.type === 'session-gap' && active.privacyWindowMs && !this.discarding) {
      this.io.emit({ type: 'session-gap', sessionId: active.sessionId });
    } else if (
      frame.type === 'session-paused' &&
      typeof frame.paused === 'boolean' &&
      active.holdingUntil === undefined &&
      !this.discarding
    ) {
      if (frame.paused) this.clearLive();
      this.active = { ...active, paused: frame.paused };
      this.io.emit({
        type: 'session-paused',
        sessionId: active.sessionId,
        paused: frame.paused,
        ...(frame.paused && frame.discardedSpeech === true ? { discardedSpeech: true } : {}),
        ...(frame.paused && !!active.privacyWindowMs && frame.intentional === true
          ? { intentional: true }
          : {}),
      });
    } else if (frame.type === 'audio-stretch' && !active.paused && !this.discarding) {
      const event = meetingStretch(frame, active);
      if (event) this.io.emit(event);
    } else if (frame.type === 'session-ended') {
      const reason = endReason(frame.reason);
      if (!reason || (reason === 'discarded' && !active.privacyWindowMs)) return;
      const errorCode = captureErrorCode(frame.errorCode);
      const invalidated = this.discarding;
      if (this.destination && !this.discarding) {
        if (this.saved.size === savedLimit) {
          const first = this.saved.keys().next();
          if (!first.done) this.saved.delete(first.value);
        }
        this.saved.set(active.sessionId, { destination: this.destination });
      }
      this.clearLive(true);
      this.stopping = false;
      this.active = null;
      this.destination = undefined;
      this.discarding = false;
      this.io.emit({
        type: 'session-ended',
        sessionId: active.sessionId,
        reason: invalidated && reason === 'discarded' ? 'user-stop' : reason,
        ...(errorCode ? { errorCode } : {}),
      });
    }
  }
}
