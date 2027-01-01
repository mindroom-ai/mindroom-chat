/** Wait for a later task, resolving true if it runs or false if abort cancels it. */
export const waitForScheduledWork = (
  signal: AbortSignal,
  schedule: (run: () => void) => () => void
): Promise<boolean> => {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (ran: boolean) => {
      signal.removeEventListener('abort', abort);
      resolve(ran);
    };
    const abort = () => {
      cancel();
      done(false);
    };
    const cancel = schedule(() => done(true));
    signal.addEventListener('abort', abort, { once: true });
  });
};

export const abortableDelay = (ms: number, signal: AbortSignal): Promise<boolean> =>
  waitForScheduledWork(signal, (run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  });
