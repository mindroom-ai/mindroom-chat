export const SILERO_SAMPLE_RATE = 16_000;
/** Legacy model input: 1536 samples = 96 ms at 16 kHz. */
export const SILERO_FRAME_SAMPLES = 1_536;
export const SILERO_POSITIVE_THRESHOLD = 0.5;
export const SILERO_NEGATIVE_THRESHOLD = 0.35;
export const SILERO_MIN_SPEECH_FRAMES = 2;

export type VadScorer = {
  score: (frame: Float32Array) => Promise<number>;
};
