import type { VadScorer } from './sileroVadFormat';
import { loadSileroVadRuntime, type SileroVadSession } from './sileroVadRuntime';
import type { SileroVadCommand, SileroVadRequest, SileroVadResponse } from './sileroVadWorker';
import { getSpeechModelDirectory } from './speechModelAssets';

export type SileroVadInstance = VadScorer & {
  reset: () => void;
  release: () => Promise<void>;
};

type VadResult = Extract<SileroVadResponse, { ok: true }>;
type WorkerClient = {
  ready: Promise<VadResult>;
  send: (command: SileroVadCommand) => Promise<VadResult>;
};

class WorkerStartupError extends Error {}

const workers: Partial<Record<'regular' | 'bounded', WorkerClient>> = {};

const getAbsoluteDirectory = (directory: string) => {
  try {
    return new URL(directory, globalThis.location?.href).href;
  } catch {
    return directory;
  }
};

const getWorker = (directory: string, bounded: boolean): WorkerClient | undefined => {
  // A deadline on abandoned meeting work must not kill a slow dictation load.
  const key = bounded ? 'bounded' : 'regular';
  if (workers[key] || typeof Worker !== 'function') return workers[key];
  let worker: Worker;
  try {
    worker = new Worker(new URL('./sileroVadWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return undefined;
  }

  let failure: Error | undefined;
  let nextId = 0;
  const pending = new Map<
    number,
    {
      resolve: (result: VadResult) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout> | undefined;
    }
  >();
  const take = (id: number) => {
    const request = pending.get(id);
    if (request) {
      clearTimeout(request.timer);
      pending.delete(id);
    }
    return request;
  };
  const send = (command: SileroVadCommand) =>
    new Promise<VadResult>((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      const id = ++nextId;
      // A caller may abandon a hung score or release. Retire the worker so its pending
      // commands and recurrent states cannot accumulate behind the stalled inference.
      const timer = bounded
        ? setTimeout(() => fail(new Error('Silero VAD worker timed out.')), 8_000)
        : undefined;
      pending.set(id, { resolve, reject, timer });
      const request: SileroVadRequest = { id, ...command };
      try {
        // Structured clone, not transfer: the segmenter still needs frame.buffer for the WAV.
        worker.postMessage(request);
      } catch (error) {
        take(id);
        reject(error);
      }
    });
  const fail = (error: Error) => {
    if (failure) return;
    failure = error;
    if (workers[key]?.send === send) delete workers[key];
    worker.terminate();
    for (const id of pending.keys()) take(id)?.reject(error);
  };

  let responded = false;
  worker.onmessage = ({ data }: MessageEvent<SileroVadResponse>) => {
    responded = true;
    const request = take(data.id);
    if (!request) return;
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
  return (workers[key] = { ready, send });
};

const abortError = () => new DOMException('Aborted', 'AbortError');

const loadInstance = async (
  signal?: AbortSignal,
  workerOnly = false
): Promise<SileroVadInstance> => {
  const directory = getSpeechModelDirectory();
  let worker = getWorker(directory, workerOnly);
  try {
    if (worker) await worker.ready;
  } catch (error) {
    if (!(error instanceof WorkerStartupError)) throw error;
    worker = undefined;
  }
  if (signal?.aborted) throw abortError();
  let session: SileroVadSession;
  if (worker) {
    const { send } = worker;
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
      release: async () => {
        await send({ type: 'release', sessionId });
      },
    };
  } else {
    if (workerOnly) throw new Error('Silero VAD worker is unavailable.');
    const runtime = await loadSileroVadRuntime(directory);
    if (signal?.aborted) throw abortError();
    session = runtime.create();
  }
  let released = false;
  return {
    score: session.score,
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

/** Gets a fresh Silero hidden state pair. Worker-only callers share a separate, bounded worker. */
export const loadSileroVad = (
  signal?: AbortSignal,
  { workerOnly = false } = {}
): Promise<SileroVadInstance> => {
  if (signal?.aborted) return Promise.reject(abortError());
  const load = loadInstance(signal, workerOnly);
  if (!signal) return load;

  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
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
