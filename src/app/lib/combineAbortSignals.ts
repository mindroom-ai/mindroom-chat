/** Combine lifetimes on browsers predating AbortSignal.any (including iOS 16.4). */
export const combineAbortSignals = (...signals: (AbortSignal | null | undefined)[]) => {
  const sources = signals.filter((signal) => signal != null);
  const controller = new AbortController();
  const cleanup = () => sources.forEach((source) => source.removeEventListener('abort', abort));
  const abort = () => {
    cleanup();
    controller.abort(sources.find((source) => source.aborted)?.reason);
  };
  if (sources.some((source) => source.aborted)) abort();
  else sources.forEach((source) => source.addEventListener('abort', abort, { once: true }));
  return { signal: controller.signal, cleanup };
};

export const abortDeadline = (ms: number, ...sources: (AbortSignal | null | undefined)[]) => {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), ms);
  const { signal, cleanup } = combineAbortSignals(deadline.signal, ...sources);
  return {
    signal,
    expired: () => deadline.signal.aborted,
    stop: () => {
      clearTimeout(timer);
      cleanup();
    },
  };
};
