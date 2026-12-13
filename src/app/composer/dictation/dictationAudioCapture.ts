import { recordDeepTraceEvent } from '../../diagnostics/deepTrace';
import {
  DICTATION_WORKLET_FILE,
  getSpeechModelDirectory,
  keepAudioContextRunning,
} from '../../lib/speechModelAssets';
import { timeDomainDataToWaveformPoint } from '../../lib/audioWaveform';
import {
  shouldUseNativeIOSMicrophone,
  startNativeIOSDictationCapture,
} from '../../native/nativeAudio';
import {
  getVoiceRecorderErrorMessage,
  VOICE_RECORDER_AUDIO_CONSTRAINTS,
} from '../voice/voiceCaptureSession';

// This bounds an acquired microphone that never starts delivering audio, not permission prompts.
const BROWSER_CAPTURE_START_TIMEOUT_MS = 10_000;
const WORKLET_STOP_TIMEOUT_MS = 150;

export class DictationCaptureError extends Error {}

export type DictationCaptureHandle = {
  readLevel?: () => number;
  /** Flushes any buffered worklet tail and stops capture (awaited on Pause and Finish). */
  stopAndFlush: () => Promise<void>;
  /** Tears down capture immediately without waiting (used on Discard and error recovery). */
  dispose: () => void;
};

export type DictationCaptureFactory = (callbacks: {
  onFrame: (frame: Float32Array) => void;
  /** Browser Dictate only: deliver the first frame here before resolving the handle. */
  onFirstBrowserFrame?: (frame: Float32Array) => void;
  onTrackEnded: () => void;
  signal?: AbortSignal;
  traceStartup?: boolean;
}) => Promise<DictationCaptureHandle>;

export type DictationAudioCaptureOptions = {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createAudioContext?: () => AudioContext;
  workletUrl?: string;
};

export const describeCaptureError = (error: unknown): string =>
  error instanceof DictationCaptureError ? error.message : getVoiceRecorderErrorMessage(error);

const getAudioContextConstructor = (): typeof AudioContext | undefined => {
  if (typeof window === 'undefined') return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  );
};

const safeDisconnect = (node?: AudioNode) => {
  try {
    node?.disconnect();
  } catch {
    // Ignore disconnect errors on torn-down graphs.
  }
};

const requestMicrophone = async (
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
): Promise<MediaStream> => {
  const acquire =
    getUserMedia ??
    ((constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints));
  try {
    return await acquire({ audio: VOICE_RECORDER_AUDIO_CONSTRAINTS });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'OverconstrainedError') {
      return acquire({ audio: true });
    }
    throw error;
  }
};

/**
 * Browser microphone + AudioWorklet capture factory. Creates and resumes the AudioContext
 * synchronously inside the caller's user gesture, downsamples to 16 kHz mono frames in
 * `dictationCaptureWorklet.js`, and flushes the final <96 ms tail before teardown on Pause/Finish.
 */
export const createBrowserCaptureFactory =
  (options: DictationAudioCaptureOptions): DictationCaptureFactory =>
  async ({ onFrame, onFirstBrowserFrame, onTrackEnded, signal, traceStartup }) => {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (traceStartup) recordDeepTraceEvent('dictation.start.browser.setup');
    const makeContext =
      options.createAudioContext ??
      (() => {
        const Ctor = getAudioContextConstructor();
        if (!Ctor) throw new DictationCaptureError('Audio capture is unavailable in this browser.');
        return new Ctor();
      });

    const context = makeContext();
    const stopKeepingRunning = keepAudioContextRunning(context);
    let stream: MediaStream | undefined;
    let sourceNode: MediaStreamAudioSourceNode | undefined;
    let workletNode: AudioWorkletNode | undefined;
    let silentGain: GainNode | undefined;
    let detachTrackEnded: (() => void) | undefined;
    let stoppedResolve: (() => void) | undefined;
    let failStartup: ((error: Error) => void) | undefined;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const onAbort = () => {
      failStartup?.(new DOMException('Aborted', 'AbortError'));
      cleanup();
    };
    const captureEnded = (message: string) => {
      if (disposed) return;
      if (failStartup) failStartup(new DictationCaptureError(message));
      else onTrackEnded();
    };
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      signal?.removeEventListener('abort', onAbort);
      stoppedResolve?.();
      stoppedResolve = undefined;
      detachTrackEnded?.();
      stopKeepingRunning();
      if (workletNode) {
        try {
          workletNode.port.onmessage = null;
          workletNode.onprocessorerror = null;
        } catch {
          // Ignore port errors on torn-down nodes.
        }
      }
      safeDisconnect(workletNode);
      safeDisconnect(silentGain);
      safeDisconnect(sourceNode);
      stream?.getTracks().forEach((track) => track.stop());
      stream = undefined;
      workletNode = undefined;
      void context.close().catch(() => undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      // Load the worklet while the microphone opens. Handle its rejection immediately,
      // but report microphone errors first, including a denied permission prompt.
      const workletSettled = (ok: boolean) => {
        if (traceStartup && !disposed) {
          recordDeepTraceEvent('dictation.start.browser.worklet_settled', { ok });
        }
        return ok;
      };
      const workletReady = (async () => {
        if (traceStartup) recordDeepTraceEvent('dictation.start.browser.worklet_start');
        if (!('audioWorklet' in context) || typeof AudioWorkletNode !== 'function') {
          throw new Error('AudioWorklet unavailable');
        }
        const workletUrl =
          options.workletUrl ?? `${getSpeechModelDirectory()}${DICTATION_WORKLET_FILE}`;
        await context.audioWorklet.addModule(workletUrl);
      })().then(
        () => workletSettled(true),
        () => workletSettled(false)
      );
      if (traceStartup) recordDeepTraceEvent('dictation.start.browser.mic_start');
      let acquired: MediaStream;
      try {
        acquired = await requestMicrophone(options.getUserMedia);
      } catch (error) {
        if (traceStartup && !disposed) {
          recordDeepTraceEvent('dictation.start.browser.mic_settled', { ok: false });
        }
        throw error;
      }
      if (disposed || signal?.aborted) {
        acquired.getTracks().forEach((track) => track.stop());
        throw new DOMException('Aborted', 'AbortError');
      }
      if (traceStartup) recordDeepTraceEvent('dictation.start.browser.mic_settled', { ok: true });
      stream = acquired;
      const startupFailure =
        onFirstBrowserFrame &&
        new Promise<never>((_, reject) => {
          failStartup = reject;
          startupTimer = setTimeout(
            () => reject(new DictationCaptureError('The microphone did not deliver audio.')),
            BROWSER_CAPTURE_START_TIMEOUT_MS
          );
        });
      const untilStartupFails = <T>(step: Promise<T>) =>
        startupFailure ? Promise.race([startupFailure, step]) : step;
      const [audioTrack] = stream.getAudioTracks();
      if (audioTrack) {
        const onEnded = () => captureEnded('The microphone track ended.');
        audioTrack.addEventListener('ended', onEnded);
        detachTrackEnded = () => audioTrack.removeEventListener('ended', onEnded);
        if (failStartup && audioTrack.readyState === 'ended') onEnded();
      }

      const loaded = await untilStartupFails(workletReady);
      if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (!loaded) throw new DictationCaptureError('Could not initialize dictation audio capture.');

      sourceNode = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      sourceNode.connect(analyser);
      const timeDomain = new Uint8Array(analyser.fftSize);
      const readLevel = () => {
        analyser.getByteTimeDomainData(timeDomain);
        return timeDomainDataToWaveformPoint(timeDomain);
      };

      silentGain = context.createGain();
      silentGain.gain.value = 0;
      silentGain.connect(context.destination);

      let acceptFirstFrame: ((frame: Float32Array) => void) | undefined;
      const firstFrame =
        onFirstBrowserFrame &&
        new Promise<void>((resolve) => {
          acceptFirstFrame = (frame) => {
            if (frame.length === 0) return;
            acceptFirstFrame = undefined;
            onFirstBrowserFrame(frame);
            resolve();
          };
        });
      try {
        const node = new AudioWorkletNode(context, 'dictation-capture-processor', {
          channelCount: 1,
          channelCountMode: 'explicit',
          channelInterpretation: 'speakers',
        });
        workletNode = node;
        if (onFirstBrowserFrame) {
          node.onprocessorerror = () => captureEnded('Dictation audio capture stopped.');
        }
        node.port.onmessage = (event: MessageEvent<unknown>) => {
          if (disposed) return;
          const data = event.data;
          if (data instanceof Float32Array) (acceptFirstFrame ?? onFrame)(data);
          else if (data instanceof ArrayBuffer)
            (acceptFirstFrame ?? onFrame)(new Float32Array(data));
          else if (
            data &&
            typeof data === 'object' &&
            (data as { type?: unknown }).type === 'stopped'
          ) {
            stoppedResolve?.();
            stoppedResolve = undefined;
          }
        };
        sourceNode.connect(node);
        node.connect(silentGain);
      } catch (error) {
        if (disposed || signal?.aborted) throw error;
        throw new DictationCaptureError('Could not initialize dictation audio capture.');
      }

      const stopAndFlush = async () => {
        if (disposed) return;
        detachTrackEnded?.();
        detachTrackEnded = undefined;
        stream?.getTracks().forEach((track) => track.stop());
        stream = undefined;
        if (workletNode) {
          await new Promise<void>((resolve) => {
            const finishWait = () => {
              clearTimeout(timer);
              stoppedResolve = undefined;
              resolve();
            };
            const timer = setTimeout(finishWait, WORKLET_STOP_TIMEOUT_MS);
            stoppedResolve = finishWait;
            try {
              workletNode?.port.postMessage({ type: 'stop' });
            } catch {
              finishWait();
            }
          });
        }
        cleanup();
      };

      const dispose = () => {
        if (disposed) return;
        try {
          workletNode?.port.postMessage({ type: 'stop' });
        } catch {
          // Ignore port errors on torn-down nodes.
        }
        cleanup();
      };

      if (firstFrame) await untilStartupFails(firstFrame);
      return { readLevel, stopAndFlush, dispose };
    } catch (error) {
      cleanup();
      throw error;
    } finally {
      clearTimeout(startupTimer);
      failStartup = undefined;
    }
  };

export const createDefaultDictationCaptureFactory = (
  options: DictationAudioCaptureOptions
): DictationCaptureFactory => {
  const browser = createBrowserCaptureFactory(options);
  if (options.getUserMedia || options.createAudioContext || options.workletUrl !== undefined)
    return browser;
  return (callbacks) => {
    if (!shouldUseNativeIOSMicrophone()) return browser(callbacks);
    const { onFrame, onTrackEnded, signal, traceStartup } = callbacks;
    if (traceStartup) recordDeepTraceEvent('dictation.start.native.bridge_start');
    return startNativeIOSDictationCapture({
      onFrame,
      onInterrupted: onTrackEnded,
      signal,
      onBridgeReady: traceStartup
        ? () => recordDeepTraceEvent('dictation.start.native.bridge_ready')
        : undefined,
    });
  };
};
