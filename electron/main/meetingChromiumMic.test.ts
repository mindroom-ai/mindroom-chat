import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { acquireMeetingMic, calibrateMeetingMicClock } from '../meetingMicInput';
import { meetingMicChannels as channels, type MeetingMicRequest } from '../meetingMicWire';
import { createMeetingChromiumMic } from './meetingChromiumMic';
import { MEETING_MIC_ORIGIN, MEETING_MIC_URL } from './bundleProtocol';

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
  getMediaAccessStatus: vi.fn<() => string>(),
  ipcRenderer: {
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
  BrowserWindow: class {
    constructor(options: unknown) {
      return fake.createWindow(options) as object;
    }
  },
  session: { fromPartition: () => ({ protocol: { handle: vi.fn() } }) },
  systemPreferences: { getMediaAccessStatus: fake.getMediaAccessStatus },
}));
vi.mock('./security', () => ({ guardMeetingMicSession: vi.fn(), guardWebContents: vi.fn() }));

it('pins the private renderer frame, rejects foreign events and destroys the document on reload', async () => {
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn() });
  const frame = { origin: MEETING_MIC_ORIGIN, url: MEETING_MIC_URL, send: vi.fn() };
  const contents = Object.assign(new EventEmitter(), { ipc, mainFrame: frame });
  const win = {
    webContents: contents,
    loadURL: vi.fn(async () => undefined),
    destroy: vi.fn(),
    isDestroyed: () => false,
  };
  fake.createWindow.mockReturnValue(win);
  const prepare = createMeetingChromiumMic();
  const receive = vi.fn();
  fake.getMediaAccessStatus.mockReturnValue('not-determined');
  expect(() => prepare(request, receive)).toThrow();
  expect(fake.createWindow).not.toHaveBeenCalled();
  fake.getMediaAccessStatus.mockReturnValue('granted');
  const doc = prepare(request, receive);
  await Promise.resolve();
  expect(win.loadURL).toHaveBeenCalledWith(MEETING_MIC_URL);
  expect(fake.createWindow).toHaveBeenCalledWith(
    expect.objectContaining({
      show: false,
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
  contents.emit('did-start-navigation');
  expect(win.destroy).toHaveBeenCalledOnce();
  expect(receive.mock.calls).toEqual([[{ type: 'bound' }], [{ type: 'failed' }]]);
  ipc.emit(channels.event, native, { type: 'bound' });
  expect(receive).toHaveBeenCalledTimes(2);
});

it.each(['downgrade', 'ambiguous inventory'] as const)(
  'stops the real preload capture on %s',
  async (failure) => {
    const downgraded = failure === 'downgrade';
    const { devices, stop } = media(downgraded ? true : 'all');
    const mediaDevices = Object.assign(new EventTarget(), devices);
    const handlers = new Map<string, (event: unknown, request: MeetingMicRequest) => void>();
    fake.ipcRenderer.once.mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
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
      if (!downgraded) {
        await vi.waitFor(() => expect(fake.ipcRenderer.invoke).toHaveBeenCalledOnce());
        devices.enumerateDevices.mockResolvedValue([input, { ...input, deviceId: 'duplicate' }]);
        mediaDevices.dispatchEvent(new Event('devicechange'));
      }
      await vi.waitFor(() => {
        expect(fake.ipcRenderer.send).toHaveBeenCalledWith(channels.event, { type: 'failed' });
      });
      expect(devices.getUserMedia).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledOnce();
      expect(processor).toHaveBeenCalledTimes(downgraded ? 0 : 1);
      expect(fake.ipcRenderer.invoke).toHaveBeenCalledTimes(downgraded ? 0 : 1);
    } finally {
      finishReading?.();
      vi.unstubAllGlobals();
    }
  }
);
