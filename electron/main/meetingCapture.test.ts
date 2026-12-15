import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MeetingCaptureEvent } from '../../src/app/lib/meetingCaptureTypes';
import { MeetingCaptureManager, meetingUnsupportedReason } from './meetingCapture';
import { parseMeetingConfig } from './meetingCaptureWire';

class FakeHelper extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly kill = vi.fn(() => true);
  readonly commands: unknown[] = [];

  constructor() {
    super();
    this.stdin.setEncoding('utf8').on('data', (chunk: string) => {
      this.commands.push(JSON.parse(chunk) as unknown);
    });
  }

  emitMessage(message: object) {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }
}

const config = {
  enabled: true,
  destinations: [{ id: '!test:example.test', label: 'Private notes' }],
  defaultDestinationId: null,
};
const [destination] = config.destinations;
if (!destination) throw new Error('Missing test destination');
const session = {
  type: 'session-started',
  sessionId: 'fake-session',
  destinationId: destination.id,
  appName: 'Example meeting app',
  bundleId: 'example.test.meeting',
  pid: 123,
  startedAtMs: 1000,
};

const wav = Buffer.alloc(44 + 16000 * 2);
wav.write('RIFF', 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(16000, 24);
wav.writeUInt32LE(32000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(wav.length - 44, 40);
const stretch = {
  type: 'audio-stretch',
  sessionId: session.sessionId,
  source: 'self',
  startedAtMs: 1200,
  durationMs: 1000,
  wavBase64: wav.toString('base64'),
};

const fixture = (reason?: ReturnType<typeof meetingUnsupportedReason>) => {
  const helper = new FakeHelper();
  const events: MeetingCaptureEvent[] = [];
  const spawn = vi.fn(() => helper);
  const openSettings = vi.fn(async (_url: string) => undefined);
  const focus = vi.fn();
  const manager = new MeetingCaptureManager(reason, {
    spawn,
    openSettings,
    focus,
    emit: (event) => events.push(event),
  });
  return { helper, manager, events, spawn, openSettings, focus };
};

afterEach(() => vi.useRealTimers());

describe('meeting capture host', () => {
  it('reports unsupported systems and does not spawn for status, an off watcher, or empty destinations', () => {
    expect(meetingUnsupportedReason('linux', '', true)).toBe('unsupported-platform');
    expect(meetingUnsupportedReason('darwin', '14.1.9', true)).toBe('requires-macos-14.2');
    expect(meetingUnsupportedReason('darwin', '14.2', false)).toBe('helper-missing');
    expect(meetingUnsupportedReason('darwin', '15.0', true)).toBeUndefined();
    const off = fixture('requires-macos-14.2');
    expect(off.manager.configure(config).supported).toBe(false);
    expect(off.spawn).not.toHaveBeenCalled();
    const { manager, spawn } = fixture();
    expect(manager.status().watcherEnabled).toBe(false);
    manager.configure({ ...config, enabled: false });
    manager.configure({ ...config, destinations: [] });
    manager.prompt();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('clamps and deduplicates options, sanitizes labels, and never chooses the first option', () => {
    const parsed = parseMeetingConfig({
      enabled: true,
      destinations: [
        { id: destination.id, label: `Fake \n\u202e${'x'.repeat(120)}` },
        { id: destination.id, label: 'duplicate' },
        ...Array.from({ length: 20 }, (_, i) => ({ id: `id-${i}`, label: 'Room' })),
      ],
      defaultDestinationId: 'missing',
    });
    expect(parsed?.destinations).toHaveLength(20);
    expect(parsed?.destinations[0]).toEqual({
      id: destination.id,
      label: `Fake ${'x'.repeat(75)}`,
    });
    expect(parsed?.defaultDestinationId).toBeNull();
    expect(parseMeetingConfig(config)?.defaultDestinationId).toBeNull();
  });

  it('manual mode only requests a native prompt; helper owns start, pause, resume and end', () => {
    const { helper, manager, spawn, events } = fixture();
    manager.configure({ ...config, enabled: false });
    expect(spawn).not.toHaveBeenCalled();
    manager.prompt(123);
    expect(helper.commands).toEqual([
      {
        type: 'configure',
        watcherEnabled: false,
        destinations: config.destinations,
        defaultDestinationId: null,
        ignoredBundleIds: [],
      },
      { type: 'prompt-manual', pid: 123 },
    ]);
    expect(manager.status().activeSession).toBeNull();
    helper.emitMessage(stretch);
    helper.emitMessage({ ...session, sessionId: 'wrong-session', destinationId: 'not-selected' });
    expect(manager.status().activeSession).toBeNull();
    expect(helper.commands.at(-1)).toEqual({ type: 'stop', sessionId: 'wrong-session' });
    helper.emitMessage(session);
    helper.emitMessage(stretch);
    helper.emitMessage({ ...stretch, source: 'remote' });
    manager.control('pause', session.sessionId);
    helper.emitMessage({ type: 'session-paused', sessionId: session.sessionId, paused: true });
    helper.emitMessage(stretch);
    manager.control('resume', session.sessionId);
    helper.emitMessage({ type: 'session-paused', sessionId: session.sessionId, paused: false });
    manager.control('stop', session.sessionId);
    helper.emitMessage({ type: 'session-ended', sessionId: session.sessionId, reason: 'auto-end' });
    expect(helper.commands.slice(3)).toEqual(
      ['pause', 'resume', 'stop'].map((type) => ({ type, sessionId: session.sessionId }))
    );
    expect(events.filter((e) => e.type !== 'status').map((e) => e.type)).toEqual([
      'session-started',
      'audio-stretch',
      'audio-stretch',
      'session-paused',
      'session-paused',
      'session-ended',
    ]);
    expect(events.filter((e) => e.type === 'audio-stretch')).toEqual(
      ['self', 'remote'].map((source) => ({
        type: 'audio-stretch',
        source,
        sessionId: session.sessionId,
        startedAtMs: stretch.startedAtMs,
        durationMs: stretch.durationMs,
        wav: Uint8Array.from(wav),
      }))
    );
    expect(manager.status().activeSession).toBeNull();
  });

  it('normalizes native app labels without stripping Unicode joiners', () => {
    const { helper, manager, events } = fixture();
    manager.configure(config);
    helper.emitMessage({ ...session, appName: '  Cafe\u0301\r\n\u202e👩‍💻  ' });
    expect(manager.status().activeSession?.appName).toBe('Café 👩‍💻');
    expect(events.at(-1)).toMatchObject({ type: 'session-started' });
    expect(helper.stdin.writableEnded).toBe(false);
  });

  it.each([
    ['blank label', { appName: '\n\u202e\u200d' }],
    ['oversized label', { appName: 'x'.repeat(1025) }],
    ['joiner in an opaque ID', { sessionId: 'id\u200d' }],
  ])('releases the helper if a native start has %s', (_name, overrides) => {
    const { helper, manager, events, spawn } = fixture();
    manager.configure(config);
    helper.emitMessage({ ...session, ...overrides });
    expect(helper.commands.at(-1)).toEqual({ type: 'quit' });
    helper.emitMessage(stretch);
    manager.prompt();
    expect(events.some((e) => e.type === 'session-started' || e.type === 'audio-stretch')).toBe(
      false
    );
    expect(manager.status()).toMatchObject({ watcherEnabled: false, activeSession: null });
    expect(spawn).toHaveBeenCalledOnce();
    helper.emit('close');
  });

  it('fails closed on an unexpected second native start instead of losing track of capture', () => {
    const { helper, manager, events } = fixture();
    manager.configure(config);
    helper.emitMessage(session);
    helper.emitMessage({ ...session, sessionId: 'unexpected-session' });
    expect(helper.commands.at(-1)).toEqual({ type: 'quit' });
    expect(manager.status()).toMatchObject({ watcherEnabled: false, activeSession: null });
    expect(events).toContainEqual({
      type: 'session-ended',
      sessionId: session.sessionId,
      reason: 'helper-crashed',
      errorCode: 'HELPER_CRASHED',
    });
    helper.emit('close');
  });

  it('rejects oversized and malformed frames without accepting trailing JSON from an overlong line', () => {
    const { helper, manager, events } = fixture();
    manager.configure(config);
    helper.emitMessage(session);
    helper.stdout.write('x'.repeat(1_300_100));
    helper.emitMessage(stretch);
    helper.emitMessage({ ...stretch, wavBase64: Buffer.alloc(901_000).toString('base64') });
    helper.emitMessage({ ...stretch, wavBase64: Buffer.alloc(wav.length).toString('base64') });
    helper.emitMessage({ ...stretch, durationMs: 1001 });
    helper.emitMessage({ ...stretch, source: 'other' });
    expect(events.some((e) => e.type === 'audio-stretch')).toBe(false);
    const valid = `${JSON.stringify(stretch)}\n`;
    helper.stdout.write(valid.slice(0, 100));
    helper.stdout.write(valid.slice(100));
    expect(events.filter((e) => e.type === 'audio-stretch')).toHaveLength(1);
  });

  it('shows permission state and only opens settings through an allowlisted target', async () => {
    const { helper, manager, openSettings } = fixture();
    manager.configure(config);
    helper.emitMessage({ type: 'capture-error', errorCode: 'SYSTEM_AUDIO_DENIED' });
    expect(manager.status()).toMatchObject({ permissions: { systemAudio: 'denied' } });
    helper.emitMessage({ type: 'open-settings', kind: 'microphone' });
    helper.emitMessage({ type: 'open-settings', kind: 'file:///etc/passwd' });
    await manager.openPermissionSettings('system-audio');
    expect(openSettings.mock.calls.flat()).toEqual([
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
      'x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture',
    ]);
  });

  it('pins saved notification and navigation to the consented destination and session', () => {
    const { helper, manager, focus, events } = fixture();
    manager.configure(config);
    helper.emitMessage(session);
    manager.configure({ ...config, destinations: [{ id: destination.id, label: 'New label' }] });
    helper.emitMessage({
      type: 'session-ended',
      sessionId: session.sessionId,
      reason: 'user-stop',
    });
    manager.notifySaved(session.sessionId, {
      roomId: '!other:example.test',
      destinationLabel: 'Wrong',
    });
    manager.notifySaved(session.sessionId, {
      roomId: destination.id,
      destinationLabel: 'Wrong',
      eventId: '$post',
    });
    expect(helper.commands.at(-1)).toEqual({
      type: 'notify-saved',
      sessionId: session.sessionId,
      roomId: destination.id,
      eventId: '$post',
      destinationLabel: destination.label,
    });
    helper.emitMessage({ type: 'open-destination', roomId: '!other:example.test', threadId: null });
    expect(focus).not.toHaveBeenCalled();
    helper.emitMessage({ type: 'open-destination', roomId: destination.id, threadId: '$post' });
    expect(focus).toHaveBeenCalledOnce();
    expect(events.at(-1)).toEqual({
      type: 'open-destination',
      roomId: destination.id,
      threadId: '$post',
    });
  });

  it('crashes fail closed and never restart; owner release drops stale helper data and kills a hung helper', () => {
    vi.useFakeTimers();
    const { helper, manager, events, spawn } = fixture();
    manager.configure(config);
    helper.emitMessage(session);
    helper.emit('close', 1);
    expect(events).toContainEqual({
      type: 'session-ended',
      sessionId: session.sessionId,
      reason: 'helper-crashed',
      errorCode: 'HELPER_CRASHED',
    });
    expect(manager.status()).toMatchObject({ watcherEnabled: false, activeSession: null });
    expect(spawn).toHaveBeenCalledOnce();

    const released = fixture();
    released.manager.configure(config);
    released.helper.emitMessage(session);
    released.manager.release();
    released.helper.emitMessage(stretch);
    released.manager.prompt();
    expect(released.events.some((e) => e.type === 'audio-stretch')).toBe(false);
    expect(released.manager.status().activeSession).toBeNull();
    expect(released.helper.commands.at(-1)).toEqual({ type: 'quit' });
    expect(released.spawn).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    expect(released.helper.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
