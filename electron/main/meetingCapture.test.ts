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
    expect(helper.commands.at(-1)).toEqual({ type: 'discardAndEnd', sessionId: session.sessionId });
    expect(events.map(({ type }) => type)).not.toContain('prompt-dismissed');
    expect(manager.status().activeSession).toBeNull();
    helper.emitMessage({ ...session, offerId: current, manual: true });
    expect(manager.status().activeSession).toMatchObject({ offerId: current });
    expect(spawn).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    'preserves a replacement offer when retiring a legacy helper (watcher=%s)',
    (enabled) => {
      const { helper, manager, events, spawn } = fixture();
      const replacementHelper = new FakeHelper();
      spawn.mockReturnValueOnce(helper).mockReturnValueOnce(replacementHelper);
      manager.configure(config);
      helper.emitMessage({
        type: 'status',
        supported: true,
        permissions: { microphone: 'granted', systemAudio: 'granted' },
      });
      helper.emitMessage(session);
      const next = { ...config, offerId: '10000000-0000-4000-8000-000000000002', enabled };

      expect(manager.configure(next)).toMatchObject({
        watcherEnabled: enabled,
        activeSession: null,
      });
      expect(helper.commands.slice(1)).toEqual([{ type: 'quit' }]);
      helper.emitMessage(stretch);
      helper.emit('close');
      expect(
        events.filter(({ type }) => type === 'session-ended' || type === 'audio-stretch')
      ).toEqual([{ type: 'session-ended', sessionId: session.sessionId, reason: 'user-stop' }]);
      const configureReplacement = expect.objectContaining({
        type: 'configure',
        offerId: next.offerId,
        watcherEnabled: enabled,
        destinations: config.destinations,
      });
      if (enabled) expect(replacementHelper.commands).toEqual([configureReplacement]);
      else {
        expect(spawn).toHaveBeenCalledOnce();
        manager.prompt(123);
        expect(replacementHelper.commands).toEqual([
          configureReplacement,
          { type: 'prompt-manual', pid: 123 },
        ]);
      }
      expect(spawn).toHaveBeenCalledTimes(2);
      replacementHelper.emitMessage({ ...session, offerId: next.offerId, manual: !enabled });
      expect(manager.status().activeSession?.offerId).toBe(next.offerId);
    }
  );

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
    expect(helper.commands.at(-1)).toEqual({ type: 'discardAndEnd', sessionId: 'wrong-session' });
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
    expect(helper.commands.at(-1)).toEqual({ type: 'discardAndEnd', sessionId: session.sessionId });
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
        { type: 'discardAndEnd', sessionId: session.sessionId },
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

it.each([true, false])(
  'keeps a protected owner through a bounded holding frame (discard=%s)',
  async (discard) => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const { helper, manager, events } = fixture();
    const telemetry = vi.fn();
    manager.setLiveSink({ devices: vi.fn(), telemetry });
    manager.configure({ ...config, supportsPrivacyHold: true });
    expect(helper.commands[0]).toMatchObject({ supportsPrivacyHold: true });
    const protectedStart = { ...session, privacyWindowMs: 10_000 };
    helper.emitMessage(protectedStart);
    helper.emitMessage(inventory);
    helper.emitMessage(meter);
    await Promise.resolve();
    expect(telemetry).not.toHaveBeenCalled();
    const hold = { type: 'session-holding', sessionId, remainingMs: 9_999 };
    for (const frame of [
      { ...hold, sessionId: 'stale' },
      ...[-1, 10001, 1.5, '5', null].map((remainingMs) => ({ ...hold, remainingMs })),
    ])
      helper.emitMessage(frame);
    expect(manager.status().activeSession?.holdingRemainingMs).toBeUndefined();
    helper.emitMessage(hold);
    helper.emitMessage({ type: 'session-paused', sessionId, paused: true });
    expect(manager.status().activeSession).toMatchObject({
      privacyWindowMs: 10_000,
      holdingRemainingMs: 9_999,
      paused: false,
    });
    vi.advanceTimersByTime(2_500);
    helper.emitMessage(hold); // A duplicate must not extend the deadline.
    expect(manager.status().activeSession?.holdingRemainingMs).toBe(7_499);
    vi.advanceTimersByTime(8_000);
    expect(manager.status().activeSession?.holdingRemainingMs).toBe(0);
    expect(manager.inputDevices(sessionId)).toBeNull();
    manager.control('stop', sessionId);
    manager.control('resume', sessionId);
    manager.control('discardAndEnd', 'stale');
    if (discard) manager.control('discardAndEnd', sessionId);
    else helper.emitMessage(stretch);
    expect(helper.commands.slice(1)).toEqual(discard ? [{ type: 'discardAndEnd', sessionId }] : []);
    const ended = {
      type: 'session-ended',
      sessionId,
      reason: discard ? 'discarded' : 'app-exited',
    };
    helper.emitMessage(ended);
    helper.emitMessage(stretch);
    helper.emitMessage(ended);
    expect(events.slice(2).map(({ type }) => type)).toEqual(
      discard
        ? ['session-holding', 'session-ended']
        : ['session-holding', 'audio-stretch', 'session-ended']
    );
    expect(manager.status().activeSession).toBeNull();
  }
);

it.each(['unnegotiated', 'bad window', 'replaced', 'released owner', 'crash'])(
  'never forwards a protected tail after %s',
  (edge) => {
    const { helper, manager, events } = fixture();
    manager.configure({ ...config, supportsPrivacyHold: edge !== 'unnegotiated' });
    helper.emitMessage({ ...session, privacyWindowMs: edge === 'bad window' ? 5000 : 10_000 });
    if (edge === 'replaced') {
      helper.emitMessage({ type: 'session-holding', sessionId, remainingMs: 3_000 });
      manager.configure({
        ...config,
        supportsPrivacyHold: true,
        destinations: [{ ...destination, label: 'New audience' }],
      });
      expect(helper.commands.at(-2)).toEqual({ type: 'discardAndEnd', sessionId });
    } else if (edge === 'released owner') manager.release();
    else if (edge === 'crash') helper.emit('close');
    helper.emitMessage(stretch);
    expect(events.map(({ type }) => type)).not.toContain('audio-stretch');
  }
);
