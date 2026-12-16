/** Target dictation audio format expected by `/api/dictation/v1/transcribe`. */
export const DICTATION_SAMPLE_RATE = 16_000;
/** Silero VAD legacy frame size: 1536 samples = 96 ms at 16 kHz. */
export const DICTATION_FRAME_SAMPLES = 1_536;
export const DICTATION_FRAME_MS = (DICTATION_FRAME_SAMPLES / DICTATION_SAMPLE_RATE) * 1000;
export const DICTATION_WAV_HEADER_BYTES = 44;
export const DICTATION_MAX_SEGMENT_BYTES = 1_000_000;

const POSITIVE_SPEECH_THRESHOLD = 0.5;
const NEGATIVE_SPEECH_THRESHOLD = 0.35;
const PRE_SPEECH_PAD_FRAMES = 4;
const REDEMPTION_FRAMES = 8;
const DEFAULT_LONG_SILENCE_FRAMES = Math.round(8_000 / DICTATION_FRAME_MS) - REDEMPTION_FRAMES;
const SOFT_CUT_FRAMES = Math.round(15_000 / DICTATION_FRAME_MS);
const SOFT_CUT_QUIET_FRAMES = 2;
export const DICTATION_HARD_CUT_FRAMES = Math.round(25_000 / DICTATION_FRAME_MS);
const HARD_CUT_SEARCH_FRAMES = Math.round(1_000 / DICTATION_FRAME_MS);
export const DICTATION_HARD_CUT_OVERLAP_FRAMES = 6;
/** Minimum voiced frames (~192 ms) accepted on both natural pauses and Finish. */
const MIN_SPEECH_FRAMES = 2;
export const SILENCE_RMS_FLOOR = 0.004;
const FALLBACK_RMS_THRESHOLD = 0.015;

export type DictationSegmentCutReason = 'natural' | 'soft' | 'hard' | 'flush';

export type DictationSegment = {
  index: number;
  wav: Blob;
  /** Contiguous WAV bytes matching `wav`, exposed synchronously for journal checkpointing. */
  wavBuffer?: ArrayBuffer;
  seconds: number;
  overlapped: boolean;
  cutReason: DictationSegmentCutReason;
  leadingQuietFrames: number;
  trailingQuietFrames: number;
  pauseBeforeMs: number;
  /** Half-open frame boundary: all pushed frames strictly before this position are fully consumed. */
  consumedThroughFramePos?: number;
};

export type VadScorer = {
  score: (frame: Float32Array) => Promise<number>;
};

export type DictationSegmenterOptions = {
  onSegment: (segment: DictationSegment) => void;
  onLongSilence?: () => void;
  longSilenceFrames?: number;
  initialSegmentIndex?: number;
  initialFramePos?: number;
  initialOverlapped?: boolean;
};

type PendingFrame = {
  kind: 'frame';
  frame: Float32Array;
  pos: number;
};

type FlushBarrier = {
  kind: 'flush';
  onBoundary?: () => void;
  resolve: () => void;
  reject: (error: unknown) => void;
  cancelled?: boolean;
};

const SCORE_CLEARED = Symbol('score cleared');

type ScoredFrame = {
  frame: Float32Array;
  prob: number;
  rms: number;
  pos: number;
};

/** Computes root-mean-square amplitude for a PCM float frame in [-1, 1]. */
export const computeFrameRms = (frame: Float32Array): number => {
  if (frame.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i += 1) {
    const sample = frame[i] ?? 0;
    sum += sample * sample;
  }
  return Math.sqrt(sum / frame.length);
};

/** Energy-based fallback scorer used when Silero VAD fails to load or score. */
const rmsFallbackScorer: VadScorer = {
  score: (frame) => Promise.resolve(computeFrameRms(frame) >= FALLBACK_RMS_THRESHOLD ? 1 : 0),
};

/** Builds a standard 44-byte RIFF/WAVE header for 16-bit mono PCM audio. */
export const buildPcm16WavHeader = (
  dataBytes: number,
  sampleRate = DICTATION_SAMPLE_RATE
): ArrayBuffer => {
  const buffer = new ArrayBuffer(DICTATION_WAV_HEADER_BYTES);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  return buffer;
};

/** Encodes mono float PCM frames in [-1, 1] into little-endian signed 16-bit PCM bytes. */
export const encodePcm16Frames = (frames: readonly Float32Array[]): ArrayBuffer => {
  let totalSamples = 0;
  for (const frame of frames) totalSamples += frame.length;

  const pcmBuffer = new ArrayBuffer(totalSamples * 2);
  const view = new DataView(pcmBuffer);

  let offset = 0;
  for (const frame of frames) {
    for (let i = 0; i < frame.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, frame[i] ?? 0));
      view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
      offset += 2;
    }
  }
  return pcmBuffer;
};

/** Decodes little-endian signed 16-bit PCM bytes back into float PCM frames in [-1, 1]. */
export const decodePcm16Frames = (
  buffer: ArrayBuffer,
  frameSamples = DICTATION_FRAME_SAMPLES
): Float32Array[] => {
  const view = new DataView(buffer);
  const totalSamples = Math.floor(buffer.byteLength / 2);
  const frames: Float32Array[] = [];
  for (let sampleOffset = 0; sampleOffset < totalSamples; sampleOffset += frameSamples) {
    const len = Math.min(frameSamples, totalSamples - sampleOffset);
    const frame = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const sample = view.getInt16((sampleOffset + i) * 2, true);
      frame[i] = sample < 0 ? sample / 0x8000 : sample / 0x7fff;
    }
    frames.push(frame);
  }
  return frames;
};

/** Encodes 16 kHz mono float PCM frames into a contiguous 16-bit PCM WAV ArrayBuffer. */
export const encodePcm16WavBuffer = (
  frames: readonly Float32Array[],
  sampleRate = DICTATION_SAMPLE_RATE
): ArrayBuffer => {
  const pcmBuffer = encodePcm16Frames(frames);
  const header = buildPcm16WavHeader(pcmBuffer.byteLength, sampleRate);
  const combined = new Uint8Array(header.byteLength + pcmBuffer.byteLength);
  combined.set(new Uint8Array(header), 0);
  combined.set(new Uint8Array(pcmBuffer), header.byteLength);
  return combined.buffer;
};

/** Encodes 16 kHz mono float PCM frames into a standard 16-bit PCM WAV Blob. */
export const encodePcm16Wav = (
  frames: readonly Float32Array[],
  sampleRate = DICTATION_SAMPLE_RATE
): Blob => new Blob([encodePcm16WavBuffer(frames, sampleRate)], { type: 'audio/wav' });

/**
 * Segments 16 kHz mono dictation PCM frames into WAV chunks <= 25 s using a single VAD state
 * machine. Buffers frames from t=0 until Silero VAD attaches (or switches to the RMS fallback
 * scorer on failure) so the opening syllable is never clipped.
 */
export class DictationSegmenter {
  private readonly onSegment: (segment: DictationSegment) => void;
  private readonly onLongSilence?: () => void;
  private readonly longSilenceFrames: number;

  private scorer: VadScorer | null = null;
  private failedScorer: VadScorer | null = null;
  private pending: (PendingFrame | FlushBarrier)[] = [];
  private drainPromise: Promise<void> | null = null;
  private resolveCleared?: () => void;

  private preSpeechPad: ScoredFrame[] = [];
  private segmentFrames: ScoredFrame[] = [];
  private speaking = false;
  private quietFrames = 0;
  private nextSegmentOverlapped = false;

  private pushedFramePos: number;
  private scoredFramePos: number;
  private segmentIndex: number;
  private silenceSinceLastSegmentFrames = 0;
  private longSilenceFired = false;
  private lastEmittedVoicedFramePos: number | null = null;
  private cleared = false;

  constructor(options: DictationSegmenterOptions) {
    this.onSegment = options.onSegment;
    this.onLongSilence = options.onLongSilence;
    this.longSilenceFrames = Math.max(1, options.longSilenceFrames ?? DEFAULT_LONG_SILENCE_FRAMES);
    this.segmentIndex = Math.max(0, options.initialSegmentIndex ?? 0);
    const initialFramePos = Math.max(0, options.initialFramePos ?? 0);
    this.pushedFramePos = initialFramePos;
    this.scoredFramePos = initialFramePos;
    this.nextSegmentOverlapped = Boolean(options.initialOverlapped);
  }

  /** Pushes one PCM frame and returns its monotonic frame position, or null when ignored. */
  pushFrame(frame: Float32Array): number | null {
    if (this.cleared) return null;

    const pos = this.pushedFramePos;
    this.pushedFramePos += 1;
    this.pending.push({ kind: 'frame', frame, pos });

    if (this.scorer) void this.scheduleDrain();
    return pos;
  }

  getPushedFramePos(): number {
    return this.pushedFramePos;
  }

  hasUnscoredWork(): boolean {
    return (
      this.pending.length > 0 ||
      this.speaking ||
      this.segmentFrames.length > 0 ||
      this.drainPromise !== null
    );
  }

  /** Earliest pushed frame position still buffered, overlapping, or awaiting scoring. */
  getUnconsumedStartFramePos(): number {
    const firstSegmentPos = this.segmentFrames[0]?.pos;
    if (firstSegmentPos !== undefined) return firstSegmentPos;
    const firstPadPos = this.preSpeechPad[0]?.pos;
    if (firstPadPos !== undefined) return firstPadPos;
    return this.scoredFramePos;
  }

  attachVad(scorer: VadScorer): Promise<void> {
    if (this.cleared || scorer === this.failedScorer) return Promise.resolve();
    this.scorer = scorer;
    return this.scheduleDrain();
  }

  markVadFailed(): Promise<void> {
    if (this.cleared) return Promise.resolve();
    if (!this.scorer) this.scorer = rmsFallbackScorer;
    return this.scheduleDrain();
  }

  /** Emits the tail at this position in the queue, after a scorer becomes available. */
  async flush(options?: { onBoundary?: () => void; signal?: AbortSignal }): Promise<void> {
    const { onBoundary, signal } = options ?? {};
    if (this.cleared || signal?.aborted) return;
    if (!this.hasUnscoredWork()) {
      this.finishBoundary();
      onBoundary?.();
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const barrier: FlushBarrier = {
        kind: 'flush',
        onBoundary,
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      const onAbort = () => {
        barrier.cancelled = true;
        const idx = this.pending.indexOf(barrier);
        if (idx !== -1) this.pending.splice(idx, 1);
        barrier.resolve();
      };
      this.pending.push(barrier);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (this.scorer) void this.scheduleDrain();
    });
  }

  clear(): void {
    this.cleared = true;
    this.scorer = null;
    this.failedScorer = null;
    for (const item of this.pending) {
      if (item.kind === 'flush') item.resolve();
    }
    this.pending.length = 0;
    this.resolveCleared?.();
    this.resetState();
    this.resetFlushBoundary();
  }

  private scheduleDrain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    let failed = false;
    this.drainPromise = Promise.resolve()
      .then(() => this.drainLoop())
      .catch((error: unknown) => {
        failed = true;
        // New requests must not join this failed drain before the finally handler runs.
        this.drainPromise = null;
        let rejectedBarrier = false;
        for (let i = 0; i < this.pending.length;) {
          const item = this.pending[i];
          if (item?.kind === 'flush' && !item.cancelled) {
            this.pending.splice(i, 1);
            item.reject(error);
            rejectedBarrier = true;
          } else {
            i += 1;
          }
        }
        if (!rejectedBarrier) throw error;
      })
      .finally(() => {
        if (failed) return undefined;
        this.drainPromise = null;
        if (this.scorer && this.pending.length > 0) return this.scheduleDrain();
        return undefined;
      });
    // Observe fire-and-forget failures without changing the promise returned to VAD callers.
    void this.drainPromise.catch(() => undefined);
    return this.drainPromise;
  }

  private async drainLoop(): Promise<void> {
    while (!this.cleared && this.scorer && this.pending.length > 0) {
      const next = this.pending.shift();
      if (!next) break;
      if (next.kind === 'flush') {
        if (!next.cancelled) {
          try {
            this.finishBoundary();
            if (!this.cleared && !next.cancelled) next.onBoundary?.();
            next.resolve();
          } catch (error) {
            next.reject(error);
          }
        }
        continue;
      }

      const { frame, pos } = next;
      const rms = computeFrameRms(frame);
      let prob: number;
      try {
        // Use a sentinel per score so completed frames do not accumulate handlers until clear().
        const cleared = new Promise<typeof SCORE_CLEARED>((resolve) => {
          this.resolveCleared = () => resolve(SCORE_CLEARED);
        });
        const score = this.scorer.score(frame);
        void score.catch(() => undefined);
        const result = await Promise.race([score, cleared]);
        if (result === SCORE_CLEARED || this.cleared) return;
        prob = result;
      } catch {
        if (this.cleared) return;
        this.failedScorer = this.scorer;
        this.scorer = rmsFallbackScorer;
        prob = await this.scorer.score(frame);
      } finally {
        this.resolveCleared = undefined;
      }
      if (this.cleared) return;
      this.scoredFramePos = pos + 1;
      this.consumeScoredFrame({ frame, prob, rms, pos });
    }
  }

  private finishBoundary(): void {
    const { speaking, segmentFrames, nextSegmentOverlapped } = this;
    this.resetState();
    try {
      if (speaking && segmentFrames.length > 0) {
        this.emitSegment(segmentFrames, nextSegmentOverlapped, 'flush');
      }
    } finally {
      this.resetFlushBoundary();
    }
  }

  private resetState(): void {
    this.preSpeechPad = [];
    this.segmentFrames = [];
    this.speaking = false;
    this.quietFrames = 0;
    this.nextSegmentOverlapped = false;
  }

  private resetFlushBoundary(): void {
    this.silenceSinceLastSegmentFrames = 0;
    this.longSilenceFired = false;
    this.lastEmittedVoicedFramePos = null;
  }

  private consumeScoredFrame(item: ScoredFrame): void {
    if (!this.speaking) {
      if (item.prob >= POSITIVE_SPEECH_THRESHOLD) {
        this.speaking = true;
        this.segmentFrames = [...this.preSpeechPad, item];
        this.preSpeechPad = [];
        this.quietFrames = 0;
        this.silenceSinceLastSegmentFrames = 0;
      } else {
        this.preSpeechPad.push(item);
        if (this.preSpeechPad.length > PRE_SPEECH_PAD_FRAMES) this.preSpeechPad.shift();
        if (this.lastEmittedVoicedFramePos !== null) {
          this.silenceSinceLastSegmentFrames += 1;
          if (
            !this.longSilenceFired &&
            this.silenceSinceLastSegmentFrames >= this.longSilenceFrames
          ) {
            this.longSilenceFired = true;
            this.onLongSilence?.();
          }
        }
      }
      return;
    }

    this.segmentFrames.push(item);
    this.quietFrames = item.prob < NEGATIVE_SPEECH_THRESHOLD ? this.quietFrames + 1 : 0;

    if (this.quietFrames >= REDEMPTION_FRAMES) {
      const frames = this.segmentFrames;
      const overlapped = this.nextSegmentOverlapped;
      this.resetState();
      this.emitSegment(frames, overlapped, 'natural');
      return;
    }

    if (this.segmentFrames.length >= SOFT_CUT_FRAMES && this.quietFrames >= SOFT_CUT_QUIET_FRAMES) {
      const frames = this.segmentFrames;
      const overlapped = this.nextSegmentOverlapped;
      this.resetState();
      this.emitSegment(frames, overlapped, 'soft');
      return;
    }

    if (this.segmentFrames.length >= DICTATION_HARD_CUT_FRAMES) {
      this.hardCut();
    }
  }

  private hardCut(): void {
    const frames = this.segmentFrames;
    const searchStart = Math.max(0, frames.length - HARD_CUT_SEARCH_FRAMES);
    let cutIndex = frames.length - 1;
    let bestProb = Infinity;
    let bestRms = Infinity;

    for (let i = searchStart; i < frames.length; i += 1) {
      const item = frames[i];
      if (!item) continue;
      if (
        item.prob < bestProb - 1e-4 ||
        (Math.abs(item.prob - bestProb) <= 1e-4 && item.rms < bestRms)
      ) {
        bestProb = item.prob;
        bestRms = item.rms;
        cutIndex = i;
      }
    }

    const emittedFrames = frames.slice(0, cutIndex + 1);
    const overlapped = this.nextSegmentOverlapped;
    const overlapStart = Math.max(0, cutIndex + 1 - DICTATION_HARD_CUT_OVERLAP_FRAMES);
    this.segmentFrames = frames.slice(overlapStart);
    this.nextSegmentOverlapped = true;
    this.speaking = true;

    let quiet = 0;
    for (let i = this.segmentFrames.length - 1; i >= 0; i -= 1) {
      if ((this.segmentFrames[i]?.prob ?? 1) < NEGATIVE_SPEECH_THRESHOLD) quiet += 1;
      else break;
    }
    this.quietFrames = quiet;

    this.emitSegment(emittedFrames, overlapped, 'hard');
  }

  private emitSegment(
    frames: readonly ScoredFrame[],
    overlapped: boolean,
    cutReason: DictationSegmentCutReason
  ): void {
    let maxProb = 0;
    let peakRms = 0;
    let voicedFrames = 0;
    let firstVoicedIndex = -1;
    let lastVoicedIndex = -1;
    let totalSamples = 0;
    const rawFrames: Float32Array[] = [];

    for (let i = 0; i < frames.length; i += 1) {
      const item = frames[i];
      if (!item) continue;
      if (item.prob > maxProb) maxProb = item.prob;
      if (item.rms > peakRms) peakRms = item.rms;
      if (item.prob >= NEGATIVE_SPEECH_THRESHOLD && item.rms >= SILENCE_RMS_FLOOR) {
        voicedFrames += 1;
        if (firstVoicedIndex === -1) firstVoicedIndex = i;
        lastVoicedIndex = i;
      }
      totalSamples += item.frame.length;
      rawFrames.push(item.frame);
    }

    if (maxProb < POSITIVE_SPEECH_THRESHOLD || peakRms < SILENCE_RMS_FLOOR) return;
    if (voicedFrames < MIN_SPEECH_FRAMES || firstVoicedIndex === -1 || lastVoicedIndex === -1) {
      return;
    }

    const seconds = totalSamples / DICTATION_SAMPLE_RATE;
    if (seconds <= 0) return;

    const firstVoicedPos = frames[firstVoicedIndex]?.pos ?? 0;
    const lastVoicedPos = frames[lastVoicedIndex]?.pos ?? firstVoicedPos;
    const pauseBeforeMs =
      this.lastEmittedVoicedFramePos === null
        ? Infinity
        : Math.max(0, firstVoicedPos - this.lastEmittedVoicedFramePos - 1) * DICTATION_FRAME_MS;

    const wavBuffer = encodePcm16WavBuffer(rawFrames, DICTATION_SAMPLE_RATE);
    const segment: DictationSegment = {
      index: this.segmentIndex,
      wav: new Blob([wavBuffer], { type: 'audio/wav' }),
      wavBuffer,
      seconds,
      overlapped,
      cutReason,
      leadingQuietFrames: firstVoicedIndex,
      trailingQuietFrames: frames.length - 1 - lastVoicedIndex,
      pauseBeforeMs,
      consumedThroughFramePos: this.getUnconsumedStartFramePos(),
    };
    this.segmentIndex += 1;
    this.silenceSinceLastSegmentFrames = 0;
    this.longSilenceFired = false;
    this.lastEmittedVoicedFramePos = lastVoicedPos;
    this.onSegment(segment);
  }
}
