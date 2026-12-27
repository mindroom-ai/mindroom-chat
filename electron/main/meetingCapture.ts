import type { EventEmitter } from 'node:events';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Writable } from 'node:stream';
import type {
  ActiveMeetingSession,
  MeetingCaptureEvent,
  MeetingCaptureHost,
  MeetingCompletionStage,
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
  meetingInputDevices,
  meetingTelemetry,
  meetingPermissions,
  meetingStretch,
  permissionKind,
  readMeetingLines,
  startedSession,
  type PermissionKind,
} from './meetingCaptureWire';

import type { PrepareMeetingMic } from './meetingChromiumMic';
import { MeetingMicTransport } from './meetingMicTransport';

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
const savedLimit = 16; // Bound the recent trusted Open pins.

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
    pcm?: Writable;
  };
  openSettings: (url: string) => Promise<void>;
  focus: () => void;
  emit: (event: MeetingCaptureEvent) => void;
  prepareMic?: PrepareMeetingMic;
};
type Helper = ReturnType<Options['spawn']>;

export const createMeetingCapture = (
  directory: string,
  version: string,
  options: Omit<Options, 'spawn'>,
  iconPath: string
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
    spawn: () => {
      const args = [String(process.pid), iconPath];
      if (!options.prepareMic) return spawn(binary, args, { stdio: ['pipe', 'pipe', 'ignore'] });
      const child = spawn(binary, [...args, '--mic-pipe'], {
        stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
      });
      const { stdin, stdout } = child;
      const pcm = child.stdio[3];
      if (!stdin || !stdout || !(pcm instanceof Writable)) {
        child.kill();
        throw new Error('Missing meeting helper pipes');
      }
      return Object.assign(child, { stdin, stdout, pcm });
    },
  });
};

type LiveSink = {
  devices: (value: MeetingInputDevices) => void;
  telemetry: (value: MeetingCaptureTelemetry) => void;
};

export class MeetingCaptureManager {
  private helper: Helper | undefined;
  private config = emptyConfig;
  private permissions = unknownPermissions;
  private active: ActiveMeetingSession | null = null;
  private destination: MeetingDestinationOption | undefined;
  private saved = new Map<string, { destination: MeetingDestinationOption; eventId?: string }>();
  private completionSession?: string;
  private discarding = false;
  private stopping = false;
  private pausePending = false;
  private readonly mic: MeetingMicTransport;
  private liveSink?: LiveSink;
  private devices?: MeetingInputDevices;
  private revision = 0;
  private pendingMeter?: { child: Helper; value: MeetingCaptureTelemetry };
  private dispatchPending = false;

  constructor(
    private readonly reason: MeetingCaptureStatus['unsupportedReason'],
    private readonly io: Options
  ) {
    this.mic = new MeetingMicTransport(io.prepareMic);
  }

  status(): MeetingCaptureStatus {
    return {
      supported: this.reason === undefined,
      ...(this.reason ? { unsupportedReason: this.reason } : {}),
      watcherEnabled: this.helper !== undefined && this.config.enabled,
      permissions: this.permissions,
      activeSession: this.active,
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
      if (this.active && this.active.offerId !== next.offerId) {
        this.discarding = true;
        this.control('stop', this.active.sessionId);
      }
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

  control(type: 'pause' | 'resume' | 'stop', sessionId: string, silentEnd?: true): void {
    if (this.active?.sessionId !== sessionId) return;
    if (type === 'pause') this.pausePending = true;
    if (type === 'pause' || this.discarding || silentEnd) this.mic.revoke();
    if (type === 'stop') {
      this.stopping = true;
      if (silentEnd) this.discarding = true;
      this.clearLive();
    }
    this.write({
      type,
      sessionId,
      ...(type === 'stop' && this.discarding && { silentEnd: true }),
    });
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

  updateCompletion(sessionId: string, stage: MeetingCompletionStage): void {
    if (this.completionSession !== sessionId) return;
    if (stage !== 'preparing') this.completionSession = undefined;
    this.write({ type: 'update-completion', sessionId, stage });
  }

  notifySaved(sessionId: string, summary: Parameters<MeetingCaptureHost['notifySaved']>[1]): void {
    const saved = this.saved.get(sessionId);
    if (
      this.completionSession !== sessionId ||
      !saved ||
      saved.destination.id !== summary.roomId ||
      !summary.eventId
    )
      return;
    this.completionSession = undefined;
    saved.eventId = summary.eventId;
    this.write({
      type: 'notify-saved',
      sessionId,
      roomId: saved.destination.id,
      destinationLabel: saved.destination.label,
      eventId: summary.eventId,
      ...(summary.partial && { partial: true }),
    });
  }

  release(): void {
    this.releaseHelper();
  }

  private releaseHelper(reason?: 'user-stop' | 'helper-crashed'): void {
    const wasLive = this.config !== emptyConfig || this.helper !== undefined;
    const sessionId = this.active?.sessionId;
    const { offerId } = this.config;
    this.clear();
    if (sessionId && reason)
      this.io.emit({
        type: 'session-ended',
        sessionId,
        reason,
        ...(reason === 'helper-crashed' ? { errorCode: 'HELPER_CRASHED' } : {}),
      });
    if (!sessionId && offerId && reason === 'helper-crashed')
      this.io.emit({ type: 'prompt-dismissed', offerId, errorCode: 'HELPER_CRASHED' });
    if (wasLive) this.publishStatus();
  }

  private clear(): void {
    const child = this.helper;
    this.helper = undefined; // Invalidate callbacks immediately, not when the process exits.
    this.mic.revoke();
    this.pausePending = false;
    this.config = emptyConfig;
    this.active = null;
    this.destination = undefined;
    this.saved.clear();
    this.completionSession = undefined;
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
    // Native also detects EOF or missing frames and repairs only the mic producer.
    child.pcm?.on('error', () => {
      if (this.helper === child) this.mic.revoke();
    });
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
      destinations,
      defaultDestinationId,
      ignoredBundleIds = [],
    } = this.config;
    this.write({
      type: 'configure',
      watcherEnabled: enabled,
      offerId,
      observeOnly,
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
          if (started.sessionId !== this.active?.sessionId)
            this.write({ type: 'stop', sessionId: started.sessionId, silentEnd: true });
          return;
        }
        if (this.active) return fail(); // Never leave a second capture running untracked.
        const destination = this.config.destinations.find(({ id }) => id === started.destinationId);
        if (
          !destination ||
          frame.manual === this.config.enabled ||
          this.config.ignoredBundleIds?.includes(started.bundleId)
        ) {
          this.write({ type: 'stop', sessionId: started.sessionId, silentEnd: true });
          // Native consumed its prompt, but this rejected start never reaches the owner.
          if (this.config.enabled) this.sendConfig();
          return;
        }
        this.clearLive(true);
        this.stopping = false;
        this.active = started;
        this.completionSession = undefined;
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
    if (frame.type === 'mic-prepare' || frame.type === 'mic-open' || frame.type === 'mic-revoke') {
      this.mic.receive(
        frame,
        () => !this.pausePending && this.sideAllowed(active.sessionId),
        (command) => this.write(command),
        this.helper?.pcm
      );
    } else if (frame.type === 'input-devices' || frame.type === 'telemetry') {
      this.receiveLive(frame, active.sessionId);
    } else if (frame.type === 'session-stopping') {
      if (this.stopping) return;
      this.stopping = true;
      this.clearLive();
      this.io.emit({ type: 'session-stopping', sessionId: active.sessionId });
    } else if (frame.type === 'session-paused' && typeof frame.paused === 'boolean') {
      this.pausePending = false;
      if (frame.paused) {
        this.mic.revoke();
        this.clearLive();
      }
      this.active = { ...active, paused: frame.paused };
      this.io.emit({
        type: 'session-paused',
        sessionId: active.sessionId,
        paused: frame.paused,
        ...(frame.paused && frame.discardedSpeech === true ? { discardedSpeech: true } : {}),
      });
    } else if (frame.type === 'audio-stretch' && !active.paused && !this.discarding) {
      const event = meetingStretch(frame, active);
      if (event) this.io.emit(event);
    } else if (frame.type === 'session-ended') {
      const reason = endReason(frame.reason);
      if (!reason) return;
      const errorCode = captureErrorCode(frame.errorCode);
      if (this.destination && !this.discarding) {
        if (this.saved.size === savedLimit) {
          const first = this.saved.keys().next();
          if (!first.done) this.saved.delete(first.value);
        }
        this.saved.set(active.sessionId, { destination: this.destination });
        if (
          reason !== 'error' &&
          reason !== 'permission-revoked' &&
          reason !== 'helper-crashed' &&
          (!errorCode || (reason === 'app-exited' && errorCode === 'APP_EXITED'))
        ) {
          this.completionSession = active.sessionId;
        }
      }
      this.mic.revoke();
      this.pausePending = false;
      this.clearLive(true);
      this.stopping = false;
      this.active = null;
      this.destination = undefined;
      this.discarding = false;
      this.io.emit({
        type: 'session-ended',
        sessionId: active.sessionId,
        reason,
        ...(errorCode ? { errorCode } : {}),
      });
    }
  }
}
