import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MeetingCaptureEvent } from '../../src/app/lib/meetingCaptureTypes';
import { MeetingCaptureManager, meetingUnsupportedReason } from './meetingCapture';
import { bindMeetingMic, type MeetingMicEvent } from '../meetingMicWire';
import { meetingMicRequest, parseMeetingConfig } from './meetingCaptureWire';
import type { PrepareMeetingMic } from './meetingChromiumMic';

class FakeHelper extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly pcmWrites: Buffer[] = [];
  stallPcm = false;
  readonly pcm = new Writable({
    highWaterMark: 16 * 1024, // One test PCM packet is enough to backpressure the fake pipe.
    write: (bytes: Buffer, _encoding, callback) => {
      this.pcmWrites.push(bytes);
      if (!this.stallPcm) callback();
    },
  });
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

const offerId = '10000000-0000-4000-8000-000000000001';
const config = {
  offerId,
  enabled: true,
  destinations: [{ id: '!test:example.test', label: 'Private notes' }],
  defaultDestinationId: null,
};
const ignoredBundleIds = Array.from({ length: 100 }, (_, i) => String(i).padEnd(255, 'x'));
const [destination] = config.destinations;
if (!destination) throw new Error('Missing test destination');
const session = {
  type: 'session-started',
  offerId,
  manual: false,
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

const fixture = (
  reason?: ReturnType<typeof meetingUnsupportedReason>,
  prepareMic?: PrepareMeetingMic
) => {
  const helper = new FakeHelper();
  const events: MeetingCaptureEvent[] = [];
  const spawn = vi.fn(() => helper);
  const openSettings = vi.fn(async (_url: string) => undefined);
  const focus = vi.fn();
  const manager = new MeetingCaptureManager(reason, {
    spawn,
    prepareMic,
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
      offerId,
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

  it('preserves 100 ignored app IDs through the native configure command', () => {
    const { helper, manager } = fixture();
    const parsed = parseMeetingConfig({
      ...config,
      ignoredBundleIds: [...ignoredBundleIds, 'example.test.overflow'],
    });
    if (!parsed) throw new Error('Invalid test config');
    expect(manager.configure(parsed).watcherEnabled).toBe(true);
    expect(helper.commands).toEqual([
      expect.objectContaining({ type: 'configure', ignoredBundleIds }),
    ]);
  });

  it('preserves verified audience flags and never defaults a known shared room', () => {
    const rooms = [
      { ...destination, personal: false },
      { id: '!dm:example.org', label: 'Assistant', personal: true },
    ];
    expect(
      parseMeetingConfig({ ...config, destinations: rooms, defaultDestinationId: destination.id })
    ).toMatchObject({
      destinations: rooms,
      defaultDestinationId: null,
    });
    expect(
      parseMeetingConfig({
        ...config,
        destinations: rooms,
        defaultDestinationId: '!dm:example.org',
      })?.defaultDestinationId
    ).toBe('!dm:example.org');
  });

  it('does not reinterpret an old native assent or outcome under a new offer for the same room', () => {
    const { helper, manager, events, spawn } = fixture();
    const old = '10000000-0000-4000-8000-000000000001';
    const current = '10000000-0000-4000-8000-000000000002';
    const initial = { ...config, offerId: old };
    manager.configure(initial);
    manager.configure({
      ...initial,
      offerId: current,
      enabled: false,
      observeOnly: true,
      destinations: [{ ...destination, personal: true }],
    });
    manager.prompt();
    helper.emitMessage({ type: 'prompt-dismissed', offerId: old });
    helper.emitMessage({ type: 'capture-error', offerId: old, errorCode: 'CAPTURE_FAILED' });
    helper.emitMessage({ ...session, offerId: old, manual: false });
    expect(helper.commands.at(-1)).toEqual({
      type: 'stop',
      sessionId: session.sessionId,
      silentEnd: true,
    });
    expect(events.map(({ type }) => type)).not.toContain('prompt-dismissed');
    expect(manager.status().activeSession).toBeNull();
    helper.emitMessage({ ...session, offerId: current, manual: true });
    expect(manager.status().activeSession).toMatchObject({ offerId: current });
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('reports native dismissal without establishing a capture session', () => {
    const { helper, manager, events } = fixture();
    manager.configure({ ...config, enabled: false });
    manager.prompt();
    helper.emitMessage({ type: 'prompt-dismissed', offerId });
    expect(events.at(-1)).toEqual({ type: 'prompt-dismissed', offerId });
    expect(manager.status().activeSession).toBeNull();
  });

  it('manual mode only requests a native prompt; helper owns start, pause, resume and end', () => {
    const { helper, manager, spawn, events } = fixture();
    manager.configure({ ...config, enabled: false });
    expect(spawn).not.toHaveBeenCalled();
    manager.prompt(123);
    expect(helper.commands).toEqual([
      {
        type: 'configure',
        offerId,
        watcherEnabled: false,
        destinations: config.destinations,
        defaultDestinationId: null,
        ignoredBundleIds: [],
      },
      { type: 'prompt-manual', pid: 123 },
    ]);
    expect(manager.status().activeSession).toBeNull();
    helper.emitMessage(stretch);
    helper.emitMessage({
      ...session,
      manual: true,
      sessionId: 'wrong-session',
      destinationId: 'not-selected',
    });
    expect(manager.status().activeSession).toBeNull();
    expect(helper.commands.at(-1)).toEqual({
      type: 'stop',
      sessionId: 'wrong-session',
      silentEnd: true,
    });
    helper.emitMessage({ ...session, manual: true });
    helper.emitMessage(stretch);
    helper.emitMessage({ ...stretch, source: 'remote' });
    manager.control('pause', session.sessionId);
    const paused = { type: 'session-paused', sessionId: session.sessionId, paused: true };
    helper.emitMessage({ ...paused, sessionId: 'wrong-session', discardedSpeech: true });
    helper.emitMessage({ ...paused, discardedSpeech: true });
    helper.emitMessage(stretch);
    manager.control('resume', session.sessionId);
    helper.emitMessage({ ...paused, paused: false, discardedSpeech: true });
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
    expect(events.filter((e) => e.type === 'session-paused')).toEqual([
      { ...paused, discardedSpeech: true },
      { ...paused, paused: false },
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

  it('forwards observe-only mode without enabling or starting an automatic watcher', () => {
    const { helper, manager, spawn } = fixture();
    const manual = parseMeetingConfig({ ...config, enabled: false, observeOnly: true });
    if (!manual) throw new Error('Invalid manual config');
    expect(manager.configure(manual).watcherEnabled).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    manager.prompt();
    expect(helper.commands[0]).toMatchObject({
      type: 'configure',
      watcherEnabled: false,
      observeOnly: true,
    });
    helper.emitMessage({ ...session, manual: true });
    const disabled = parseMeetingConfig({ ...manual, observeOnly: false });
    if (!disabled) throw new Error('Invalid disabled config');
    expect(manager.configure(disabled)).toMatchObject({
      watcherEnabled: false,
      activeSession: { sessionId: session.sessionId },
    });
    expect(helper.commands.at(-1)).toMatchObject({ type: 'configure', watcherEnabled: false });
    expect(helper.commands.at(-1)).not.toMatchObject({ observeOnly: true });
    helper.emitMessage({
      type: 'session-ended',
      sessionId: session.sessionId,
      reason: 'user-stop',
    });
    manager.notifySaved(session.sessionId, {
      roomId: destination.id,
      destinationLabel: destination.label,
      eventId: '$row',
    });
    expect(helper.commands.at(-1)).toMatchObject({
      type: 'notify-saved',
      sessionId: session.sessionId,
      roomId: destination.id,
    });
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('rejects delayed automatic assent after opt-out even if the offer ID is unchanged', () => {
    const { helper, manager } = fixture();
    manager.configure(config);
    manager.configure({ ...config, enabled: false });
    helper.emitMessage(session);
    expect(manager.status().activeSession).toBeNull();
    expect(helper.commands.at(-1)).toEqual({
      type: 'stop',
      sessionId: session.sessionId,
      silentEnd: true,
    });
  });

  it('keeps the consented session and its final audio when only the watcher is disabled', () => {
    const { helper, manager, events } = fixture();
    manager.configure(config);
    helper.emitMessage(session);

    expect(manager.configure({ ...config, enabled: false })).toMatchObject({
      watcherEnabled: false,
      activeSession: { sessionId: session.sessionId },
    });
    expect(helper.commands.at(-1)).toMatchObject({ type: 'configure', watcherEnabled: false });
    manager.control('stop', session.sessionId);
    expect(helper.commands.at(-1)).toEqual({ type: 'stop', sessionId: session.sessionId });
    helper.emitMessage(stretch);
    helper.emitMessage({
      type: 'session-ended',
      sessionId: session.sessionId,
      reason: 'user-stop',
    });
    expect(events.slice(-2).map(({ type }) => type)).toEqual(['audio-stretch', 'session-ended']);
  });

  it('discards a renderer-rejected session without forwarding speech or retaining its destination', () => {
    const { helper, manager, events, focus } = fixture();
    manager.configure(config);
    helper.emitMessage(session);

    manager.control('stop', session.sessionId, true);
    const stop = { type: 'stop', sessionId: session.sessionId, silentEnd: true };
    expect(helper.commands.at(-1)).toEqual(stop);
    helper.emitMessage(stretch);
    helper.emitMessage({
      type: 'session-ended',
      sessionId: session.sessionId,
      reason: 'user-stop',
    });

    expect(events.filter(({ type }) => type !== 'status').map(({ type }) => type)).toEqual([
      'session-started',
      'session-ended',
    ]);
    manager.updateCompletion(session.sessionId, 'preparing');
    expect(helper.commands.at(-1)).toEqual(stop);
    helper.emitMessage({ type: 'open-destination', roomId: destination.id });
    expect(focus).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'ends before idle when destinations become empty (watcher=%s)',
    (enabled) => {
      const { helper, manager, events } = fixture();
      manager.configure({ ...config, enabled });
      if (!enabled) manager.prompt();
      helper.emitMessage({ ...session, manual: !enabled });
      const started = events.length;
      const empty = { ...config, enabled, destinations: [] };
      const idle = manager.configure(empty);
      expect(idle).toMatchObject({ watcherEnabled: false, activeSession: null });
      expect(helper.commands.at(-1)).toEqual({ type: 'quit' });
      expect(events.slice(started)).toEqual([
        { type: 'session-ended', sessionId: session.sessionId, reason: 'user-stop' },
        { type: 'status', status: idle },
      ]);
      const ended = events.length;
      helper.emitMessage(stretch);
      helper.emitMessage({
        type: 'session-ended',
        sessionId: session.sessionId,
        reason: 'user-stop',
      });
      helper.emit('close');
      manager.configure(empty);
      expect(events).toHaveLength(ended);
    }
  );

  it('keeps a large backpressured command but fails closed if the pending queue fills', () => {
    const { helper, manager, events } = fixture();
    manager.configure(config);
    helper.emitMessage(session);
    const write = vi.spyOn(helper.stdin, 'write');
    const large = { ...config, ignoredBundleIds };
    helper.stdin.cork();
    manager.configure(large);
    const frameBytes = helper.stdin.writableLength;
    const updates = Math.ceil(helper.stdin.writableHighWaterMark / frameBytes);
    for (let i = 1; i < updates; i++) manager.configure(large);
    expect(write.mock.results.at(-1)).toMatchObject({ type: 'return', value: false });
    expect(manager.status().activeSession?.sessionId).toBe(session.sessionId);
    helper.stdin.uncork();
    expect(helper.commands.at(-1)).toMatchObject({ type: 'configure', ignoredBundleIds });

    const before = events.length;
    write.mockClear();
    helper.stdin.cork();
    const fits = Math.floor((helper.stdin.writableHighWaterMark + 65_537) / frameBytes);
    for (let i = 0; i <= fits && !helper.stdin.writableEnded; i++) manager.configure(large);
    expect(helper.stdin.writableEnded).toBe(true);
    expect(write).toHaveBeenCalledTimes(fits);
    expect(events.slice(before).filter((event) => event.type === 'session-ended')).toEqual([
      {
        type: 'session-ended',
        sessionId: session.sessionId,
        reason: 'helper-crashed',
        errorCode: 'HELPER_CRASHED',
      },
    ]);
    expect(manager.status()).toMatchObject({ watcherEnabled: false, activeSession: null });
    helper.emit('close');
  });

  it('fails closed rather than sending a JSON frame larger than the native command limit', () => {
    const { helper, manager } = fixture();
    const destinations = Array.from({ length: 20 }, (_, i) => ({
      id: String(i).padEnd(1024, '\\'),
      label: '🎙'.repeat(80),
      personal: i === 0,
    }));
    const parsed = parseMeetingConfig({
      ...config,
      destinations,
      defaultDestinationId: destinations[0]?.id,
      ignoredBundleIds,
    });
    if (!parsed) throw new Error('Invalid test config');
    expect(manager.configure(parsed).watcherEnabled).toBe(false);
    expect(helper.commands).toEqual([{ type: 'quit' }]);
    helper.emit('close');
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
    ['an invalid offer ID', { offerId: 'bad' }],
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

  it.each(['unoffered destination', 'newly ignored app'] as const)(
    'stops a native session with %s before re-arming the verified watcher',
    (reason) => {
      const { helper, manager, events } = fixture();
      manager.configure(config);
      manager.configure({ ...config, ignoredBundleIds: [session.bundleId] });
      const rejected =
        reason === 'unoffered destination'
          ? { ...session, destinationId: '!unknown:example.test', bundleId: 'example.other' }
          : session;
      helper.emitMessage(rejected);
      expect(manager.status().activeSession).toBeNull();
      expect(events.map(({ type }) => type)).not.toContain('session-started');
      expect(helper.commands.slice(2)).toEqual([
        { type: 'stop', sessionId: session.sessionId, silentEnd: true },
        helper.commands[1],
      ]);
    }
  );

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
    helper.emitMessage({ type: 'capture-error', offerId, errorCode: 'SYSTEM_AUDIO_DENIED' });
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
      partial: true,
    });
    expect(helper.commands.at(-1)).toEqual({
      type: 'notify-saved',
      sessionId: session.sessionId,
      roomId: destination.id,
      eventId: '$post',
      partial: true,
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

  it('forwards only the current ended session’s completion and never restarts the helper', () => {
    const { helper, manager, spawn } = fixture();
    manager.configure(config);
    helper.emitMessage(session);
    const initial = helper.commands.length;
    manager.updateCompletion(session.sessionId, 'preparing');
    expect(helper.commands).toHaveLength(initial);
    const end = { type: 'session-ended', sessionId: session.sessionId, reason: 'user-stop' };
    helper.emitMessage(end);
    manager.updateCompletion('stale', 'preparing');
    manager.updateCompletion(session.sessionId, 'preparing');
    expect(helper.commands.slice(initial)).toEqual([
      { type: 'update-completion', sessionId: session.sessionId, stage: 'preparing' },
    ]);
    manager.updateCompletion(session.sessionId, 'unconfirmed');
    expect(helper.commands.at(-1)).toMatchObject({
      type: 'update-completion',
      stage: 'unconfirmed',
    });
    const closed = helper.commands.length;
    manager.updateCompletion(session.sessionId, 'preparing');
    manager.notifySaved(session.sessionId, {
      roomId: destination.id,
      destinationLabel: '',
      eventId: '$late',
    });
    expect(helper.commands).toHaveLength(closed);
    manager.release();
    manager.updateCompletion(session.sessionId, 'failed');
    expect(helper.commands.at(-1)).toEqual({ type: 'quit' });
    expect(spawn).toHaveBeenCalledOnce();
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
    expect(
      released.events.some((e) => e.type === 'audio-stretch' || e.type === 'session-ended')
    ).toBe(false);
    expect(released.manager.status().activeSession).toBeNull();
    expect(released.helper.commands.at(-1)).toEqual({ type: 'quit' });
    expect(released.spawn).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    expect(released.helper.kill).toHaveBeenCalledWith('SIGKILL');
  });
});

const micId = '10000000-0000-4000-8000-000000000002';
const headsetId = '10000000-0000-4000-8000-000000000003';
const { sessionId } = session;
const inventory = {
  type: 'input-devices',
  sessionId,
  revision: 1,
  running: true,
  selectedId: micId,
  defaultId: micId,
  suggestedId: null,
  devices: [
    { id: micId, label: ' Desk\n\u202E麦克风 ', bluetooth: false },
    { id: headsetId, label: 'Headset', bluetooth: true },
  ],
};
const meter = {
  type: 'telemetry',
  sessionId,
  revision: 1,
  micLevel: 0.3,
  remoteLevel: 0,
  micSilent: false,
  remoteSilent: true,
  checkSystemAudio: true,
};

it('isolates, validates and coalesces live frames without changing capture status', async () => {
  const { helper, manager, events, spawn } = fixture();
  const devices = vi.fn();
  const telemetry = vi.fn();
  manager.setLiveSink({ devices, telemetry });
  expect(manager.inputDevices(sessionId)).toBeNull();
  expect(manager.setInputDevice(sessionId, 1, micId)).toBe(false);
  expect(spawn).not.toHaveBeenCalled();
  manager.configure(config);
  helper.emitMessage({ ...session, offerId: '10000000-0000-4000-8000-000000000009' });
  helper.emitMessage(inventory);
  expect(devices).not.toHaveBeenCalled();
  helper.emitMessage(session);
  const eventCount = events.length;
  for (const invalid of [
    { sessionId: 'another' },
    { running: 'true' },
    { revision: 0 },
    { revision: Number.MAX_SAFE_INTEGER + 1 },
    { devices: Array.from({ length: 33 }, () => inventory.devices[0]) },
    { devices: [{ id: micId, label: 'x'.repeat(1025), bluetooth: false }] },
    { devices: [...inventory.devices, inventory.devices[0]] },
    { devices: [{ id: 'not-opaque' }] },
    { selectedId: null },
    { suggestedId: 'not-a-member' },
  ])
    helper.emitMessage({ ...inventory, ...invalid });
  expect(devices).not.toHaveBeenCalled();
  helper.emitMessage(inventory);
  const accepted = manager.inputDevices(sessionId);
  expect(accepted).toEqual({
    sessionId,
    revision: 1,
    running: true,
    selectedId: micId,
    defaultId: micId,
    suggestedId: null,
    devices: [{ id: micId, label: 'Desk 麦克风', bluetooth: false }, inventory.devices[1]],
  });
  expect(devices).toHaveBeenCalledExactlyOnceWith(accepted);
  for (const invalid of [
    { sessionId: 'another' },
    { revision: 2 },
    { micLevel: NaN },
    { micLevel: 1.01 },
    { remoteLevel: -0.01 },
    { micSilent: 0 },
    { remoteSilent: false },
  ])
    helper.emitMessage({ ...meter, ...invalid });
  await Promise.resolve();
  expect(telemetry).not.toHaveBeenCalled();
  helper.emitMessage(meter);
  helper.emitMessage({ ...meter, micLevel: 0.8, extra: 'not forwarded' });
  await Promise.resolve();
  expect(telemetry).toHaveBeenCalledExactlyOnceWith({
    sessionId,
    revision: 1,
    micLevel: 0.8,
    remoteLevel: 0,
    micSilent: false,
    remoteSilent: true,
    checkSystemAudio: true,
  });
  expect(manager.setInputDevice('another', 1, headsetId)).toBe(false);
  expect(manager.setInputDevice(sessionId, 2, headsetId)).toBe(false);
  expect(manager.setInputDevice(sessionId, 1, 'unknown')).toBe(false);
  expect(manager.setInputDevice(sessionId, 1, headsetId)).toBe(true);
  expect(helper.commands.at(-1)).toEqual({
    type: 'set-input-device',
    sessionId,
    revision: 1,
    deviceId: headsetId,
  });
  expect(manager.inputDevices(sessionId)?.selectedId).toBe(micId); // forwarding is not Bluetooth approval
  helper.emitMessage(meter);
  helper.emitMessage({ ...inventory, revision: 2, running: false, selectedId: null });
  helper.emitMessage(inventory);
  helper.emitMessage({ ...meter, revision: 2 });
  await Promise.resolve();
  expect(telemetry).toHaveBeenCalledTimes(1);
  expect(manager.inputDevices(sessionId)).toMatchObject({ revision: 2, running: false });
  expect(manager.setInputDevice(sessionId, 2, micId)).toBe(false);
  expect(events).toHaveLength(eventCount);
});

it('forwards native stopping only for the live session, before final speech and end', async () => {
  const { helper, manager, events } = fixture();
  const telemetry = vi.fn();
  manager.setLiveSink({ devices: vi.fn(), telemetry });
  manager.configure(config);
  helper.emitMessage(session);
  helper.emitMessage(inventory);
  const stopping = { type: 'session-stopping', sessionId };
  helper.emitMessage({ ...stopping, sessionId: 'old-session' });
  expect(manager.inputDevices(sessionId)).not.toBeNull();
  helper.emitMessage(meter);
  helper.emitMessage(stopping);
  helper.emitMessage(stopping);
  await Promise.resolve();
  expect(manager.inputDevices(sessionId)).toBeNull();
  expect(telemetry).not.toHaveBeenCalled();
  expect(manager.status().activeSession?.sessionId).toBe(sessionId);
  expect(events.filter(({ type }) => type === 'session-stopping')).toEqual([stopping]);

  helper.emitMessage(stretch);
  helper.emitMessage({ type: 'session-ended', sessionId, reason: 'user-stop' });
  helper.emitMessage(stopping);
  expect(events.slice(-3).map(({ type }) => type)).toEqual([
    'session-stopping',
    'audio-stretch',
    'session-ended',
  ]);
});

it.each(['pause', 'stop', 'replace offer', 'release', 'crash'] as const)(
  'drops side state and pending meters on %s without fencing authorized final speech',
  async (edge) => {
    const { helper, manager, events } = fixture();
    const telemetry = vi.fn();
    manager.setLiveSink({ devices: vi.fn(), telemetry });
    manager.configure(config);
    helper.emitMessage(session);
    helper.emitMessage(inventory);
    helper.emitMessage(meter);
    if (edge === 'pause') helper.emitMessage({ type: 'session-paused', sessionId, paused: true });
    else if (edge === 'stop') manager.control('stop', sessionId);
    else if (edge === 'replace offer')
      manager.configure({ ...config, offerId: '10000000-0000-4000-8000-000000000009' });
    else if (edge === 'release') manager.release();
    else helper.emit('close');
    helper.emitMessage({ ...inventory, revision: 2 });
    helper.emitMessage(stretch);
    await Promise.resolve();
    expect(telemetry).not.toHaveBeenCalled();
    expect(manager.inputDevices(sessionId)).toBeNull();
    expect(manager.setInputDevice(sessionId, 2, micId)).toBe(false);
    expect(events.at(-1)?.type === 'audio-stretch').toBe(edge === 'stop');
    if (edge === 'pause') {
      helper.emitMessage({ type: 'session-paused', sessionId, paused: false });
      helper.emitMessage(inventory);
      expect(manager.inputDevices(sessionId)).toBeNull();
      helper.emitMessage({ ...inventory, revision: 3 });
      expect(manager.inputDevices(sessionId)?.revision).toBe(3);
    }
  }
);

const routeId = '20000000-0000-4000-8000-000000000001';
const micRequest = {
  sessionId: session.sessionId,
  routeId,
  generation: '30000000-0000-4000-8000-000000000001',
  names: ['USB Desk Mic'],
};
const micDevice = { kind: 'audioinput', deviceId: 'exact-input', label: 'USB Desk Mic' } as const;

it('binds only a current, unique exact browser input and never selects an alias', () => {
  expect(meetingMicRequest(micRequest)).toEqual(micRequest);
  expect(meetingMicRequest({ ...micRequest, names: [''] })).toBeUndefined();
  expect(
    meetingMicRequest({ ...micRequest, names: ['USB Desk Mic', 'USB Desk Mic'] })
  ).toBeUndefined();
  expect(bindMeetingMic(micRequest, [micDevice])).toBe('exact-input');
  expect(bindMeetingMic(micRequest, [{ ...micDevice, label: 'USB Desk Mic (1234:5678)' }])).toBe(
    'exact-input'
  );
  expect(
    bindMeetingMic(micRequest, [{ ...micDevice, label: 'USB Desk Mic (Bluetooth)' }])
  ).toBeUndefined();
  expect(
    bindMeetingMic(micRequest, [
      { ...micDevice, deviceId: 'default', label: 'Default - USB Desk Mic' },
      micDevice,
    ])
  ).toBe('exact-input');
  expect(
    bindMeetingMic(micRequest, [{ ...micDevice, deviceId: 'communications' }])
  ).toBeUndefined();
  expect(bindMeetingMic(micRequest, [{ ...micDevice, label: '' }, micDevice])).toBeUndefined();
  expect(
    bindMeetingMic(micRequest, [micDevice, { ...micDevice, deviceId: 'another-input' }])
  ).toBeUndefined();
  expect(
    bindMeetingMic(micRequest, [micDevice, { ...micDevice, label: 'Different label' }])
  ).toBeUndefined();
  expect(bindMeetingMic(micRequest, [{ ...micDevice, label: 'USB Desk Mic (2)' }])).toBeUndefined();
});

const { generation } = micRequest;
const micOffer = { ...micRequest, type: 'mic-prepare' };
const micRevoke = { ...micOffer, type: 'mic-revoke' };
const micClosed = { type: 'mic-closed', sessionId, generation };
const micFrame: MeetingMicEvent = {
  type: 'frame',
  frame: { hostTime: 1337.5, rate: 48_000, samples: new Float32Array(4_800).fill(0.25) },
};

function micFixture() {
  let receive: ((event: MeetingMicEvent) => void) | undefined;
  const open = vi.fn();
  const close = vi.fn();
  const prepare = vi.fn<PrepareMeetingMic>((_request, callback) => {
    receive = callback;
    return { open, close };
  });
  const f = fixture(undefined, prepare);
  f.manager.configure(config);
  f.helper.emitMessage(session);
  return {
    ...f,
    prepare,
    open,
    close,
    mic: (event: MeetingMicEvent) => receive?.(event),
    startMic() {
      f.helper.emitMessage(micOffer);
      receive?.({ type: 'bound' });
      f.helper.emitMessage({ ...micOffer, type: 'mic-open' });
    },
  };
}

it('requires native revalidation before opening, and fences offers and writes to the active generation', () => {
  const { helper, events, prepare, open, close, mic } = micFixture();
  helper.emitMessage({ ...micOffer, sessionId: 'old-session' });
  expect(prepare).not.toHaveBeenCalled();
  helper.emitMessage(micOffer);
  helper.emitMessage(micOffer);
  expect(prepare).toHaveBeenCalledOnce();
  mic(micFrame);
  expect(helper.pcmWrites).toHaveLength(0);
  mic({ type: 'bound' });
  mic({ type: 'bound' });
  expect(
    helper.commands.filter((command) => (command as { type?: string }).type === 'mic-bound')
  ).toHaveLength(1);
  expect(open).not.toHaveBeenCalled();
  helper.emitMessage({ ...micOffer, type: 'mic-open', generation: routeId });
  expect(open).not.toHaveBeenCalled();
  helper.emitMessage({ ...micOffer, type: 'mic-open' });
  expect(open).toHaveBeenCalledOnce();
  mic(micFrame);
  const bytes = helper.pcmWrites[0];
  expect(bytes?.length).toBe(32 + 4 * 4800);
  expect(bytes?.subarray(0, 16).toString('hex')).toBe(generation.replaceAll('-', ''));
  expect(bytes?.readDoubleLE(16)).toBe(1337.5);
  expect(bytes?.readUInt32LE(24)).toBe(48000);
  expect(bytes?.readFloatLE(32)).toBe(0.25);
  expect(events.map(({ type }) => type)).toEqual(['status', 'session-started']);
  helper.emitMessage(micRevoke);
  helper.emitMessage(micRevoke);
  helper.emitMessage({ ...micRevoke, generation: routeId });
  expect(close).toHaveBeenCalledOnce();
  expect(helper.commands).not.toContainEqual(expect.objectContaining({ type: 'mic-closed' }));
  mic(micFrame);
  helper.emitMessage(micOffer);
  expect(prepare).toHaveBeenCalledOnce();
  expect(helper.pcmWrites).toHaveLength(1);
  mic({ type: 'closed' });
  mic({ type: 'closed' });
  helper.emitMessage(micRevoke);
  expect(
    helper.commands.filter((command) => (command as { type?: string }).type === 'mic-closed')
  ).toEqual([micClosed]);
});

it('keeps control independent from bounded PCM and fences busy and stale producers through pause and Stop', () => {
  const { manager, helper, mic, close, open, prepare, startMic } = micFixture();
  startMic();
  helper.stallPcm = true;
  const pcmWrite = vi.spyOn(helper.pcm, 'write');
  for (let i = 0; i < 50; i++) mic(micFrame);
  expect(pcmWrite).toHaveBeenCalledOnce();
  expect(helper.pcm.writableLength).toBe(32 + 4 * 4800);
  manager.control('stop', session.sessionId);
  expect(helper.commands.at(-1)).toMatchObject({ type: 'stop' });
  expect(close).not.toHaveBeenCalled();
  helper.emitMessage({ ...micOffer, type: 'mic-revoke' });
  expect(close).toHaveBeenCalledOnce();
  // Don't let backpressure mask a write from the revoked producer.
  vi.spyOn(helper.pcm, 'writableNeedDrain', 'get').mockReturnValue(false);
  mic(micFrame);
  expect(pcmWrite).toHaveBeenCalledOnce();
  expect(helper.pcm.writableLength).toBe(32 + 4 * 4800);
  expect(open).toHaveBeenCalledOnce();
  helper.emitMessage({ ...micOffer, generation: routeId });
  expect(prepare).toHaveBeenCalledOnce();
});

it('revokes access on pause before native revoke but waits for the release receipt', () => {
  const { manager, helper, mic, close, open } = micFixture();
  helper.emitMessage(inventory);
  expect(manager.inputDevices(sessionId)).not.toBeNull();
  helper.emitMessage(micOffer);
  mic({ type: 'bound' });
  manager.control('pause', session.sessionId);
  expect(manager.inputDevices(sessionId)).toBeNull();
  helper.emitMessage({ ...micOffer, type: 'mic-open' });
  helper.emitMessage(micRevoke);
  expect(helper.commands.at(-1)).toMatchObject({ type: 'pause' });
  expect(close).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  mic({ type: 'closed' });
  expect(helper.commands.at(-1)).toEqual(micClosed);
});

it('requests native fallback when the private renderer fails while leaving the remote session alive', () => {
  const { manager, helper, mic, close, startMic } = micFixture();
  startMic();
  mic({ type: 'failed' });
  mic({ type: 'failed' });
  expect(
    helper.commands.filter((command) => (command as { type?: string }).type === 'mic-failed')
  ).toEqual([{ type: 'mic-failed', sessionId: session.sessionId, generation }]);
  expect(manager.status().activeSession?.sessionId).toBe(session.sessionId);
  expect(helper.kill).not.toHaveBeenCalled();
});

it('releases the private producer across owner replacement without delivering queued frames', () => {
  const { manager, helper, spawn, mic, close, open, prepare, startMic } = micFixture();
  startMic();
  manager.release();
  expect(manager.status().activeSession).toBeNull();
  const replacement = new FakeHelper();
  spawn.mockReturnValue(replacement);
  manager.configure(config);
  mic(micFrame);
  mic({ type: 'closed' });
  helper.emitMessage({ ...micOffer, generation: routeId });
  expect(replacement.commands.map((command) => (command as { type?: string }).type)).toEqual([
    'configure',
  ]);
  expect(prepare).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(helper.pcmWrites).toHaveLength(0);
});
