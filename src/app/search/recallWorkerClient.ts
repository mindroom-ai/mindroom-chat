import type { RecallWorkInput, RecallWorkResult } from './recall.worker';

type Task = {
  id: number;
  work: RecallWorkInput;
  resolve: (result: RecallWorkResult | undefined) => void;
};
export function createRecallWorker() {
  const worker = new Worker(new URL('./recall.worker.ts', import.meta.url), { type: 'module' });
  const queued: Task[] = [];
  let active: Task | undefined;
  let id = 0;
  let running = true;
  const stop = () => {
    running = false;
    worker.terminate();
    active?.resolve(undefined);
    active = undefined;
    queued.splice(0).forEach(({ resolve }) => resolve(undefined));
  };
  const pump = () => {
    if (active || !running) return;
    active = queued.shift();
    if (active) worker.postMessage({ ...active.work, id: active.id });
  };
  worker.onerror = stop;
  worker.onmessage = ({ data }: MessageEvent<RecallWorkResult>) => {
    if (active?.id !== data.id) return;
    active.resolve(data);
    active = undefined;
    pump();
  };
  return {
    stop,
    send: (work: RecallWorkInput) =>
      new Promise<RecallWorkResult | undefined>((resolve) => {
        if (!running) {
          resolve(undefined);
          return;
        }
        if (work.action === 'search') {
          const stale = queued.findIndex(({ work }) => work.action === 'search');
          if (stale >= 0) queued.splice(stale, 1)[0]?.resolve(undefined);
        }
        queued.push({ id: ++id, work, resolve });
        pump();
      }),
  };
}
