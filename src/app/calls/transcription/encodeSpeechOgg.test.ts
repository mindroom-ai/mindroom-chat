import { afterEach, expect, it, vi } from 'vitest';
import { encodeSpeechOgg } from './encodeSpeechOgg';

const opusHead = new Uint8Array(19);
opusHead.set(new TextEncoder().encode('OpusHead'));
opusHead.set([1, 1, 56, 1], 8); // Mono, version 1, 312 samples of priming.
const silence = new Uint8Array([0xf8, 0xff, 0xfe]); // One independent 20 ms packet.

const installCodecs = () => {
  const encoded = vi.fn<(config: AudioEncoderConfig) => void>();
  class AudioDataStub {
    readonly numberOfFrames: number;
    constructor(init: AudioDataInit) {
      this.numberOfFrames = init.numberOfFrames;
    }
    close() {}
  }
  class Packet implements EncodedAudioChunk {
    readonly type = 'key';
    readonly duration = 20_000;
    readonly byteLength = silence.length;
    constructor(readonly timestamp: number) {}
    copyTo(out: AllowSharedBufferSource) {
      const bytes = ArrayBuffer.isView(out)
        ? new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
        : new Uint8Array(out);
      bytes.set(silence);
    }
  }
  class Encoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    private config!: AudioEncoderConfig;
    private frames = 0;
    state = 'configured';
    encodeQueueSize = 0;
    constructor(private readonly callbacks: AudioEncoderInit) {}
    configure(config: AudioEncoderConfig) {
      this.config = config;
    }
    encode(data: AudioData) {
      this.frames += data.numberOfFrames;
    }
    async flush() {
      if (!this.frames) return;
      encoded(this.config);
      const last = Math.ceil(((this.frames * 48_000) / this.config.sampleRate + 312) / 960);
      this.frames = 0;
      for (let i = 0; i < last; i += 1) {
        this.callbacks.output(
          new Packet(i * 20_000),
          i === 0 ? { decoderConfig: { ...this.config, description: opusHead.slice() } } : undefined
        );
      }
    }
    close() {
      this.state = 'closed';
    }
  }
  class Decoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    state = 'configured';
    constructor(private readonly callbacks: AudioDecoderInit) {}
    configure() {}
    decode() {}
    async flush() {
      this.callbacks.output({
        numberOfFrames: 8192,
        copyTo: (out: Float32Array) => {
          out[4096] = 1;
        },
        close: () => undefined,
      } as unknown as AudioData);
    }
    close() {
      this.state = 'closed';
    }
  }
  vi.stubGlobal('EncodedVideoChunk', class {});
  vi.stubGlobal('EncodedAudioChunk', Packet);
  vi.stubGlobal('AudioData', AudioDataStub);
  vi.stubGlobal('AudioEncoder', Encoder);
  vi.stubGlobal('AudioDecoder', Decoder);
  return encoded;
};

afterEach(() => vi.unstubAllGlobals());
it('fails locally without codec support or when already aborted', async () => {
  const pcm = new Uint8Array(12_800);
  vi.stubGlobal('AudioEncoder', undefined);
  await expect(encodeSpeechOgg(pcm, new AbortController().signal)).rejects.toThrow();
  const encoded = installCodecs();
  await expect(encodeSpeechOgg(pcm, AbortSignal.abort())).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(encoded).not.toHaveBeenCalled();
});

it.each([400, 487, 25_000])(
  'muxes an independent mono %dms clip from the exact PCM view',
  async (ms) => {
    const encoded = installCodecs();
    const pcm = new Uint8Array(new ArrayBuffer(ms * 32 + 16), 8, ms * 32);
    const { blob, playableSamples } = await encodeSpeechOgg(pcm, new AbortController().signal);
    expect(encoded).toHaveBeenCalledWith(
      expect.objectContaining({ sampleRate: 16_000, numberOfChannels: 1, bitrate: 24_000 })
    );
    expect(playableSamples).toBe(Math.ceil((ms * 48 + 312) / 960) * 960 - 312);
    expect(blob.type).toBe('audio/ogg');
    expect(blob.size).toBeLessThan(pcm.byteLength);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const header = new TextDecoder().decode(bytes.subarray(0, 47));
    expect(header.startsWith('OggS')).toBe(true);
    expect(header).toContain('OpusHead\x01\x01');
    expect(bytes[46]).toBe(0);
  }
);
