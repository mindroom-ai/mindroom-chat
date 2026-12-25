import type { RecallWorkInput, RecallWorkResult } from './recall.worker';

export function createRecallWorker() {
  const worker = new Worker(new URL('./recall.worker.ts', import.meta.url), { type: 'module' });
  const tasks = new Map<number, (result: RecallWorkResult | undefined) => void>();
  let id = 0;
  let running = true;
  const stop = () => {
    running = false;
    worker.terminate();
    tasks.forEach((resolve) => resolve(undefined));
    tasks.clear();
  };
  worker.onerror = stop;
  worker.onmessage = ({ data }: MessageEvent<RecallWorkResult>) => {
    tasks.get(data.id)?.(data);
    tasks.delete(data.id);
  };
  return {
    stop,
    send: (work: RecallWorkInput) =>
      new Promise<RecallWorkResult | undefined>((resolve) => {
        if (!running) {
          resolve(undefined);
          return;
        }
        tasks.set(++id, resolve);
        worker.postMessage({ ...work, id });
      }),
  };
}
