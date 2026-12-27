import { describe, expect, it, vi } from 'vitest';
import { acquireMeetingMic, calibrateMeetingMicClock } from '../meetingMicInput';
import type { MeetingMicRequest } from '../meetingMicWire';

const request: MeetingMicRequest = { sessionId: 'session', routeId: 'route', names: ['Desk Mic'] };
const input = { kind: 'audioinput', label: 'Desk Mic', deviceId: 'input-id' } as MediaDeviceInfo;

function media(echoCancellation: boolean | string = 'all') {
  const stop = vi.fn();
  const track = {
    stop,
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
      acquireMeetingMic(devices, request, new AbortController().signal)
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
    await expect(acquireMeetingMic(devices, request, signal.signal)).rejects.toThrow();
    expect(devices.getUserMedia).not.toHaveBeenCalled();
    devices.getUserMedia.mockImplementationOnce(async () => {
      signal.abort();
      return stream;
    });
    await expect(acquireMeetingMic(devices, request, signal.signal)).rejects.toThrow();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('closes when the exact browser inventory becomes ambiguous during open', async () => {
    const { devices, stop } = media();
    devices.enumerateDevices
      .mockResolvedValueOnce([input])
      .mockResolvedValueOnce([input, { ...input, deviceId: 'duplicate' }]);
    await expect(
      acquireMeetingMic(devices, request, new AbortController().signal)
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
