import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireMeetingMic, calibrateMeetingMicClock } from '../meetingMicInput';
import { meetingMicChannels as channels, type MeetingMicRequest } from '../meetingMicWire';
import { createMeetingChromiumMic } from './meetingChromiumMic';
import { MEETING_MIC_ORIGIN, MEETING_MIC_URL } from './bundleProtocol';
import { guardMeetingMicSession } from './security';

const request: MeetingMicRequest = {
  sessionId: 'session',
  routeId: 'route',
  generation: 'generation',
  names: ['Desk Mic'],
};
const input = { kind: 'audioinput', label: 'Desk Mic', deviceId: 'input-id' } as MediaDeviceInfo;

function media(echoCancellation: boolean | string = 'all') {
  const stop = vi.fn();
  const track = {
    stop,
    addEventListener: vi.fn(),
    getSettings: () => ({ deviceId: 'input-id', echoCancellation, autoGainControl: false }),
  } as unknown as MediaStreamTrack;
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as MediaStream;
  const devices = {
    enumerateDevices: vi.fn(async () => [input]),
    getUserMedia: vi.fn(async (_constraints: MediaStreamConstraints) => stream),
  };
  return { devices, stop, track, stream };
}

describe('private meeting microphone acquisition', () => {
  it('checks effective settings on the exact input and closes a downgraded stream', async () => {
    const { devices, stop } = media(true);
    await expect(
      acquireMeetingMic(devices, request, new AbortController().signal, input.deviceId)
    ).rejects.toThrow();
    expect(devices.getUserMedia).toHaveBeenCalledOnce();
    expect(devices.getUserMedia).toHaveBeenCalledWith({
      audio: {
        deviceId: { exact: 'input-id' },
        echoCancellation: { ideal: 'all' },
        autoGainControl: false,
        channelCount: { ideal: 1 },
      },
      video: false,
    });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('never opens an unbound input or keeps a stream returned after cancellation', async () => {
    const { devices, stop, stream } = media();
    const signal = new AbortController();
    devices.enumerateDevices.mockResolvedValueOnce([{ ...input, label: '' }]);
    await expect(
      acquireMeetingMic(devices, request, signal.signal, input.deviceId)
    ).rejects.toThrow();
    expect(devices.getUserMedia).not.toHaveBeenCalled();
    devices.getUserMedia.mockImplementationOnce(async () => {
      signal.abort();
      return stream;
    });
    await expect(
      acquireMeetingMic(devices, request, signal.signal, input.deviceId)
    ).rejects.toThrow();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('closes when the exact browser inventory becomes ambiguous during open', async () => {
    const { devices, stop } = media();
    devices.enumerateDevices
      .mockResolvedValueOnce([input])
      .mockResolvedValueOnce([input, { ...input, deviceId: 'duplicate' }]);
    await expect(
      acquireMeetingMic(devices, request, new AbortController().signal, input.deviceId)
    ).rejects.toThrow();
    expect(stop).toHaveBeenCalledOnce();
  });
});

it('maps page time using the lowest round-trip latency, not frame delivery time', () => {
  const now = vi
    .fn<() => number>()
    .mockReturnValueOnce(100)
    .mockReturnValueOnce(117)
    .mockReturnValueOnce(200)
    .mockReturnValueOnce(202)
    .mockReturnValueOnce(300)
    .mockReturnValueOnce(304);
  const host = vi
    .fn<() => number>()
    .mockReturnValueOnce(10.11)
    .mockReturnValueOnce(10.201)
    .mockReturnValueOnce(10.31);
  expect(calibrateMeetingMicClock(host, now)).toBeCloseTo(10);
  expect(
    calibrateMeetingMicClock(
      () => NaN,
      () => 1
    )
  ).toBeUndefined();
});

const fake = vi.hoisted(() => ({
  createWindow: vi.fn(),
  createView: vi.fn(),
  getMediaAccessStatus: vi.fn<() => string>(),
  ipcRenderer: {
    on: vi.fn<(channel: string, listener: (event: unknown, generation: string) => void) => void>(),
    once: vi.fn<
      (channel: string, listener: (event: unknown, request: MeetingMicRequest) => void) => void
    >(),
    send: vi.fn(),
    sendSync: vi.fn(() => 30),
    invoke: vi.fn(),
  },
}));
vi.mock('electron', () => ({
  ipcRenderer: fake.ipcRenderer,
  BrowserWindow: fake.createWindow,
  WebContentsView: class {
    constructor(options: unknown) {
      return fake.createView(options) as object;
    }
  },
  session: { fromPartition: () => ({ protocol: { handle: vi.fn() } }) },
  systemPreferences: { getMediaAccessStatus: fake.getMediaAccessStatus },
}));
vi.mock('./security', () => ({ guardMeetingMicSession: vi.fn(), guardWebContents: vi.fn() }));

afterEach(() => vi.useRealTimers());

const proofCases = ['receipt', 'failure receipt', 'renderer exit'] as const;

it.each(proofCases)('retires the pinned document only on %s', async (proof) => {
  vi.useFakeTimers();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn() });
  const frame = { origin: MEETING_MIC_ORIGIN, url: MEETING_MIC_URL, send: vi.fn() };
  const contents = Object.assign(new EventEmitter(), {
    ipc,
    mainFrame: frame,
    loadURL: vi.fn(async () => undefined),
    close: vi.fn(),
    isDestroyed: () => false,
    forcefullyCrashRenderer: vi.fn(),
  });
  fake.createView.mockClear().mockReturnValue({ webContents: contents });
  const prepare = createMeetingChromiumMic();
  const receive = vi.fn();
  fake.getMediaAccessStatus.mockReturnValue('not-determined');
  expect(() => prepare(request, receive)).toThrow();
  expect(fake.createView).not.toHaveBeenCalled();
  fake.getMediaAccessStatus.mockReturnValue('granted');
  const doc = prepare(request, receive);
  await Promise.resolve();
  expect(fake.createWindow).not.toHaveBeenCalled();
  expect(contents.loadURL).toHaveBeenCalledWith(MEETING_MIC_URL);
  expect(fake.createView).toHaveBeenCalledWith(
    expect.objectContaining({
      webPreferences: expect.objectContaining({
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      }),
    })
  );
  expect(frame.send).toHaveBeenCalledWith(channels.prepare, request);
  const native = { sender: contents, senderFrame: frame };
  ipc.emit(channels.event, { ...native, senderFrame: { ...frame } }, { type: 'bound' });
  doc.open();
  expect(receive).not.toHaveBeenCalled();
  expect(frame.send).not.toHaveBeenCalledWith(channels.open);
  ipc.emit(channels.event, native, { type: 'bound' });
  doc.open();
  expect(frame.send).toHaveBeenCalledWith(channels.open);
  if (proof === 'receipt') doc.close();
  else if (proof === 'failure receipt') ipc.emit(channels.event, native, { type: 'failed' });
  else contents.emit('did-start-navigation');
  expect(frame.send).toHaveBeenLastCalledWith(channels.close, request.generation);
  const [, owner, mayOpen] = vi.mocked(guardMeetingMicSession).mock.lastCall ?? [];
  expect(owner?.()).toBeUndefined();
  expect(mayOpen?.()).toBe(false);
  const clock = { ...native, returnValue: 0 };
  ipc.emit(channels.clock, clock);
  expect(clock.returnValue).toBeNull();
  const receipt = { type: 'closed', generation: request.generation };
  ipc.emit(channels.event, { ...native, senderFrame: { ...frame } }, receipt);
  ipc.emit(channels.event, native, { ...receipt, generation: 'old' });
  expect(receive.mock.calls).toEqual([[{ type: 'bound' }]]);
  expect(contents.close).not.toHaveBeenCalled();
  if (proof !== 'renderer exit') ipc.emit(channels.event, native, receipt);
  else {
    vi.runOnlyPendingTimers();
    expect(contents.forcefullyCrashRenderer).toHaveBeenCalledOnce();
    expect(contents.close).not.toHaveBeenCalled();
    contents.emit('destroyed');
    expect(receive.mock.calls).toEqual([[{ type: 'bound' }]]);
    contents.emit('render-process-gone');
  }
  expect(contents.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
  expect(receive.mock.calls).toEqual([
    [{ type: 'bound' }],
    [{ type: proof === 'receipt' ? 'closed' : 'failed' }],
  ]);
  ipc.emit(channels.event, native, receipt);
  expect(receive).toHaveBeenCalledTimes(2);
  expect(() => prepare({ ...request, generation: 'next' }, receive)).not.toThrow();
});

const preloadCases = [
  'downgrade',
  'ambiguous inventory',
  'open close',
  'pending close',
  'pending devicechange',
] as const;

it.each(preloadCases)(
  'stops the real preload track before its release receipt on %s',
  async (edge) => {
    const pending = edge === 'pending close' || edge === 'pending devicechange';
    const opens = !pending && edge !== 'downgrade';
    const { devices, stop, stream } = media(edge === 'downgrade' ? true : 'all');
    let finishOpening: ((stream: MediaStream) => void) | undefined;
    const acquiring = new Promise<MediaStream>((resolve) => {
      finishOpening = resolve;
    });
    if (pending) devices.getUserMedia.mockReturnValue(acquiring);
    const mediaDevices = Object.assign(new EventTarget(), devices);
    const handlers = new Map<string, (event: unknown, request: MeetingMicRequest) => void>();
    fake.ipcRenderer.once.mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
    });
    const close = vi.fn<(event: unknown, generation: string) => void>();
    fake.ipcRenderer.on.mockImplementation((channel, handler) => {
      if (channel === channels.close) close.mockImplementation(handler);
    });
    fake.ipcRenderer.send.mockClear();
    fake.ipcRenderer.invoke.mockClear();
    const audio = {
      numberOfChannels: 1,
      numberOfFrames: 480,
      sampleRate: 48000,
      timestamp: 500,
      copyTo: vi.fn(),
      close: vi.fn(),
    };
    let finishReading: (() => void) | undefined;
    const nextFrame = new Promise<{ done: true }>((resolve) => {
      finishReading = () => resolve({ done: true });
    });
    const reader = {
      read: vi.fn().mockResolvedValueOnce({ value: audio }).mockReturnValue(nextFrame),
      cancel: vi.fn(),
    };
    const processor = vi.fn(
      class {
        readonly readable = { getReader: () => reader };
      }
    );
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('navigator', { mediaDevices });
    vi.stubGlobal('MediaStreamTrackProcessor', processor);
    try {
      vi.resetModules();
      await import('../meetingMicPreload');
      handlers.get(channels.prepare)?.(null, request);
      await vi.waitFor(() => {
        expect(fake.ipcRenderer.send).toHaveBeenCalledWith(channels.event, { type: 'bound' });
      });
      expect(devices.getUserMedia).not.toHaveBeenCalled();
      handlers.get(channels.open)?.(null, request);
      await vi.waitFor(() => expect(devices.getUserMedia).toHaveBeenCalledOnce());
      if (opens) await vi.waitFor(() => expect(fake.ipcRenderer.invoke).toHaveBeenCalledOnce());
      if (edge === 'ambiguous inventory' || edge === 'pending devicechange') {
        devices.enumerateDevices.mockResolvedValue([input, { ...input, deviceId: 'duplicate' }]);
        mediaDevices.dispatchEvent(new Event('devicechange'));
      }
      if (edge !== 'open close' && edge !== 'pending close')
        await vi.waitFor(() => {
          expect(fake.ipcRenderer.send).toHaveBeenCalledWith(channels.event, { type: 'failed' });
        });
      close(null, request.generation);
      const receipt = { type: 'closed', generation: request.generation };
      if (pending) {
        await Promise.resolve();
        expect(fake.ipcRenderer.send).not.toHaveBeenCalledWith(channels.event, receipt);
        expect(stop).not.toHaveBeenCalled();
        finishOpening?.(stream);
      }
      await vi.waitFor(() => {
        expect(fake.ipcRenderer.send).toHaveBeenLastCalledWith(channels.event, receipt);
      });
      expect(stop).toHaveBeenCalledOnce();
      expect(stop.mock.invocationCallOrder[0]).toBeLessThan(
        fake.ipcRenderer.send.mock.invocationCallOrder.at(-1) ?? 0
      );
      expect(processor).toHaveBeenCalledTimes(opens ? 1 : 0);
      expect(fake.ipcRenderer.invoke).toHaveBeenCalledTimes(opens ? 1 : 0);
    } finally {
      finishOpening?.(stream);
      finishReading?.();
      vi.unstubAllGlobals();
    }
  }
);
