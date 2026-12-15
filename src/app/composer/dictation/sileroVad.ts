import { getSpeechModelDirectory } from '../../lib/speechModelAssets';
import type { VadScorer } from './dictationSegmenter';
import { loadSileroVadRuntime, type SileroVadSession } from './sileroVadRuntime';
import type { SileroVadCommand, SileroVadRequest, SileroVadResponse } from './sileroVadWorker';

export type SileroVadInstance = VadScorer & {
  reset: () => void;
  release: () => Promise<void>;
};

type VadResult = Extract<SileroVadResponse, { ok: true }>;
type WorkerLease = {
  ready: Promise<VadResult>;
  send: (command: SileroVadCommand) => Promise<VadResult>;
  releaseSession: (sessionId: number) => void;
  release: () => void;
};
type WorkerGeneration = { reserve: () => WorkerLease };

class WorkerStartupError extends Error {}

const IDLE_WORKER_TIMEOUT_MS = 5_000;
const abortError = () => new DOMException('Aborted', 'AbortError');
let sharedWorker: WorkerGeneration | undefined;

const getAbsoluteDirectory = (directory: string) => {
  try {
    return new URL(directory, globalThis.location?.href).href;
  } catch {
    return directory;
  }
};

const getWorker = (directory: string): WorkerGeneration | undefined => {
  if (sharedWorker || typeof Worker !== 'function') return sharedWorker;
  let worker: Worker;
  try {
    worker = new Worker(new URL('./sileroVadWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return undefined;
  }

  const page = globalThis.document;
  const pageWindow = globalThis.window;
  let leases = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let pageHidden = false;
  let failure: Error | undefined;
  let nextId = 0;
  const pending = new Map<
    number,
    { resolve: (result: VadResult) => void; reject: (e: Error) => void }
  >();
  const send = (command: SileroVadCommand) =>
    new Promise<VadResult>((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      const request: SileroVadRequest = { id, ...command };
      try {
        // Structured clone, not transfer: the segmenter still needs frame.buffer for the WAV.
        worker.postMessage(request);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  const fail = (error: Error) => {
    if (failure) return;
    failure = error;
    if (sharedWorker === generation) sharedWorker = undefined;
    clearTimeout(idleTimer);
    page?.removeEventListener('visibilitychange', onVisibilityChange);
    pageWindow?.removeEventListener('pagehide', onPageHide);
    pageWindow?.removeEventListener('pageshow', onPageShow);
    worker.terminate();
    pending.forEach(({ reject }) => reject(error));
    pending.clear();
  };
  const dispose = () => fail(abortError());
  const shouldDisposeWhenIdle = () => pageHidden || page?.visibilityState === 'hidden';
  const onPageHide = () => {
    pageHidden = true;
    if (leases === 0) dispose();
  };
  const onPageShow = () => {
    pageHidden = false;
  };
  const onVisibilityChange = () => {
    if (page.visibilityState === 'hidden' && leases === 0) dispose();
  };
  const releaseSession = (sessionId: number) => {
    if (failure) return;
    // Best effort: a stalled worker must not hold the caller or keep its own lease alive.
    try {
      worker.postMessage({ id: ++nextId, type: 'release', sessionId } satisfies SileroVadRequest);
    } catch {
      // The worker may already be gone.
    }
  };
  const generation: WorkerGeneration = {
    reserve: () => {
      clearTimeout(idleTimer);
      leases += 1;
      let released = false;
      return {
        ready,
        send,
        releaseSession,
        release: () => {
          if (released) return;
          released = true;
          leases -= 1;
          if (failure || leases !== 0) return;
          if (shouldDisposeWhenIdle()) dispose();
          else idleTimer = setTimeout(dispose, IDLE_WORKER_TIMEOUT_MS);
        },
      };
    },
  };
  page?.addEventListener('visibilitychange', onVisibilityChange);
  pageWindow?.addEventListener('pagehide', onPageHide);
  pageWindow?.addEventListener('pageshow', onPageShow);

  let responded = false;
  worker.onmessage = ({ data }: MessageEvent<SileroVadResponse>) => {
    if (failure) return;
    responded = true;
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.ok) request.resolve(data);
    else request.reject(new Error(data.error));
  };
  const failWorker = (message: string) =>
    fail(responded ? new Error(message) : new WorkerStartupError(message));
  worker.onerror = ({ message }) => failWorker(message || 'Silero VAD worker failed.');
  worker.onmessageerror = () => failWorker('Could not read a Silero VAD worker message.');

  const ready = send({ type: 'init', directory: getAbsoluteDirectory(directory) }).catch(
    (error: unknown) => {
      // ONNX may keep a failed initialization for the lifetime of the worker.
      fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  );
  if (!failure) sharedWorker = generation;
  return generation;
};

const loadInstance = async (
  directory: string,
  lease: WorkerLease | undefined,
  signal?: AbortSignal
): Promise<SileroVadInstance> => {
  try {
    if (lease) await lease.ready;
  } catch (error) {
    if (!(error instanceof WorkerStartupError)) throw error;
    lease?.release();
    lease = undefined;
  }
  if (signal?.aborted) throw abortError();
  let session: SileroVadSession;
  if (lease) {
    const { send, releaseSession, release: releaseLease } = lease;
    const created = await send({ type: 'create' });
    if (created.type !== 'create') throw new Error('Missing Silero VAD session ID.');
    const { sessionId } = created;
    session = {
      score: async (frame) => {
        const result = await send({ type: 'score', sessionId, frame });
        if (result.type !== 'score') throw new Error('Missing Silero VAD score.');
        return result.prob;
      },
      reset: async () => {
        await send({ type: 'reset', sessionId });
      },
      release: () => {
        releaseSession(sessionId);
        releaseLease();
        return Promise.resolve();
      },
    };
  } else {
    const runtime = await loadSileroVadRuntime(directory);
    if (signal?.aborted) throw abortError();
    session = runtime.create();
  }
  let released = false;
  return {
    score: (frame) =>
      released ? Promise.reject(new Error('VAD session released.')) : session.score(frame),
    reset: () => {
      if (!released) void session.reset().catch(() => undefined);
    },
    release: async () => {
      if (released) return;
      released = true;
      await session.release();
    },
  };
};

/** Gets a fresh Silero hidden state pair, reusing the shared ONNX session while leased. */
export const loadSileroVad = (signal?: AbortSignal): Promise<SileroVadInstance> => {
  if (signal?.aborted) return Promise.reject(abortError());
  const directory = getSpeechModelDirectory();
  // Reserve before awaiting init so a pending acquisition counts as active.
  const lease = getWorker(directory)?.reserve();
  const load = loadInstance(directory, lease, signal).catch((error: unknown) => {
    lease?.release();
    throw error;
  });
  if (!signal) return load;

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      lease?.release();
      reject(abortError());
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    void load.then(
      (instance) => {
        signal.removeEventListener('abort', onAbort);
        // If create was already in flight at abort, dispose the hidden state on arrival.
        if (signal.aborted) void instance.release().catch(() => undefined);
        else resolve(instance);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
};
