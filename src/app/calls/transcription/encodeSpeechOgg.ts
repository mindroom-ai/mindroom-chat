import {
  AudioSample,
  AudioSampleSource,
  BufferTarget,
  OggOutputFormat,
  Output,
  Quality,
} from 'mediabunny';
import { untilAborted } from '../../lib/mindroomRequestError';

/** A standalone stream; the muxer owns packetization, priming, CRCs and granules. */
export async function encodeSpeechOgg(pcm: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  if (
    typeof globalThis.AudioEncoder?.isConfigSupported !== 'function' ||
    typeof globalThis.AudioData !== 'function' ||
    typeof globalThis.AudioDecoder?.isConfigSupported !== 'function' ||
    pcm.byteLength < 12_800 ||
    pcm.byteLength > 800_000 ||
    pcm.byteLength % 2
  )
    throw new Error('Unsupported speech encoding profile');

  let preSkip: number | undefined;
  let finalGranule: bigint | undefined;
  const target = new BufferTarget();
  const format = new OggOutputFormat({
    onPage(data, position) {
      const page = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const flags = page.getUint8(5);
      if (position === 0 && flags === 2) {
        const packet = 27 + page.getUint8(26);
        if (
          data.byteLength === packet + 19 &&
          String.fromCharCode(...data.subarray(packet, packet + 8)) === 'OpusHead' &&
          data[packet + 8] === 1 &&
          data[packet + 9] === 1 &&
          data[packet + 18] === 0 &&
          page.getBigUint64(6, true) === 0n
        )
          preSkip = page.getUint16(packet + 10, true);
      }
      if (flags & 4) finalGranule = page.getBigUint64(6, true);
    },
  });
  const output = new Output({ format, target });
  const source = new AudioSampleSource({
    codec: 'opus',
    quality: new Quality({ bitrate: 24_000 }),
  });
  output.addAudioTrack(source);
  try {
    await untilAborted(output.start(), signal);
    signal.throwIfAborted();
    const sample = new AudioSample({
      data: pcm,
      format: 's16',
      sampleRate: 16_000,
      numberOfChannels: 1,
      timestamp: 0,
    });
    try {
      await untilAborted(source.add(sample), signal);
    } finally {
      sample.close();
    }
    signal.throwIfAborted();
    await untilAborted(output.finalize(), signal);
    signal.throwIfAborted();
    const buffer = target.buffer;
    const playableSamples = Number(finalGranule) - (preSkip ?? NaN);
    if (
      !buffer?.byteLength ||
      buffer.byteLength > 1_000_000 ||
      preSkip === undefined ||
      preSkip > 3840 ||
      !Number.isSafeInteger(playableSamples) ||
      playableSamples <= 0 ||
      playableSamples > 1_440_000 ||
      Math.abs(playableSamples - (pcm.byteLength / 2) * 3) > 960
    )
      throw new Error('Invalid encoded speech profile');
    return { blob: new Blob([buffer], { type: 'audio/ogg' }), playableSamples };
  } catch (error) {
    void output.cancel().catch(() => undefined);
    throw error;
  }
}
