import type { createStore } from 'jotai';
import { untilAborted } from '../../computer/clientSessions';
import { instructionMicAtom, liveCaptureAtom } from '../capture/liveCapture';
import {
  createDefaultDictationCaptureFactory,
  type DictationCaptureHandle,
} from '../dictation/dictationAudioCapture';
import { DICTATION_SAMPLE_RATE, encodePcm16Wav } from '../dictation/dictationSegmenter';
import type { DictationTranscriber } from '../dictation/dictationSession';

// A single short clip fits within one dictation transcription request.
const MAX_SAMPLES = DICTATION_SAMPLE_RATE * 25;

export const voiceInstruction = (
  store: ReturnType<typeof createStore>,
  client: DictationTranscriber,
  roomId: string,
  cancelled: AbortSignal
) => {
  if (cancelled.aborted || store.get(liveCaptureAtom) || store.get(instructionMicAtom))
    return undefined;
  const mic = new AbortController();
  const signal = AbortSignal.any([cancelled, mic.signal]);
  let apply = () => {};
  const applied = new Promise<void>((resolve) => {
    apply = resolve;
  });
  let capture: DictationCaptureHandle | undefined;
  const release = () => {
    if (store.get(instructionMicAtom) === mic) store.set(instructionMicAtom, undefined);
    const owned = capture;
    capture = undefined;
    owned?.dispose();
  };
  store.set(instructionMicAtom, mic);
  signal.addEventListener('abort', release, { once: true });
  const instruction = (async () => {
    const frames: Float32Array[] = [];
    let samples = 0;
    try {
      const opening = createDefaultDictationCaptureFactory({})({
        signal,
        onTrackEnded: () => mic.abort(),
        onFrame: (frame) => {
          if (signal.aborted) return;
          samples += frame.length;
          if (samples > MAX_SAMPLES) mic.abort();
          else frames.push(frame);
        },
      }).then((handle) => {
        // The permission dialog itself may outlive the composer and cannot be aborted.
        if (signal.aborted) handle.dispose();
        else capture = handle;
      });
      await untilAborted(opening, signal);
      await untilAborted(applied, signal);
      await untilAborted(capture?.stopAndFlush() ?? Promise.resolve(), signal);
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', release);
      release();
    }
    if (!samples) return '';
    const result = await client.transcribe(encodePcm16Wav(frames), { roomId }, cancelled);
    return result.text.trim();
  })();
  return { apply, instruction };
};
