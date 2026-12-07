import type { createStore } from 'jotai';
import { untilAborted } from '../../computer/clientSessions';
import { instructionMicAtom, liveCaptureAtom } from '../capture/liveCapture';
import { createDefaultDictationCaptureFactory } from '../dictation/dictationAudioCapture';
import { DICTATION_SAMPLE_RATE, encodePcm16Wav } from '../dictation/dictationSegmenter';
import type { DictationTranscriber } from '../dictation/dictationSession';

// A single short clip fits within one dictation transcription request.
const MAX_SAMPLES = DICTATION_SAMPLE_RATE * 25;

export const voiceInstruction = (
  store: ReturnType<typeof createStore>,
  client: DictationTranscriber,
  roomId: string,
  cancelled: AbortSignal,
  onTranscribing: () => void
) => {
  if (store.get(liveCaptureAtom) || store.get(instructionMicAtom)) return undefined;
  const mic = new AbortController();
  const signal = AbortSignal.any([cancelled, mic.signal]);
  let apply = () => {};
  const applied = new Promise<void>((resolve) => {
    apply = resolve;
  });
  store.set(instructionMicAtom, mic);
  const instruction = (async () => {
    const frames: Float32Array[] = [];
    let samples = 0;
    try {
      const capture = await createDefaultDictationCaptureFactory({})({
        signal,
        onTrackEnded: () => mic.abort(),
        onFrame: (frame) => {
          samples += frame.length;
          if (samples > MAX_SAMPLES) mic.abort();
          else frames.push(frame);
        },
      });
      try {
        await untilAborted(applied, signal);
        await capture.stopAndFlush();
        signal.throwIfAborted();
      } finally {
        capture.dispose();
      }
    } finally {
      if (store.get(instructionMicAtom) === mic) store.set(instructionMicAtom, undefined);
    }
    onTranscribing();
    if (!samples) return '';
    const result = await client.transcribe(encodePcm16Wav(frames), { roomId }, cancelled);
    return result.text.trim();
  })();
  return { apply, instruction };
};
