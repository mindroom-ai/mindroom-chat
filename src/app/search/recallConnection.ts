import { RecallProviderError, type RecallProvider } from './recallProvider';

/** Recheck the same approved route after a transient status response, never another destination. */
export const startRecallConnection = (
  connect: () => Promise<RecallProvider>,
  authorized: () => boolean,
  ready: (provider: RecallProvider) => void,
  failure: (error: unknown) => void,
  signal: AbortSignal
) => {
  let running = false;
  let after = 0;
  let timer: number | undefined;
  const retry = () => {
    window.clearTimeout(timer);
    if (signal.aborted || !authorized() || !navigator.onLine || running) return;
    if (after > Date.now()) {
      timer = window.setTimeout(retry, Math.min(2147483647, after - Date.now()));
      return;
    }
    running = true;
    void connect()
      .then((provider) => {
        if (!signal.aborted && authorized()) ready(provider);
      })
      .catch((error: unknown) => {
        if (signal.aborted || !authorized()) return;
        if (error instanceof RecallProviderError && error.state === 'paused')
          after = Date.now() + Math.max(700, error.retryAfterMs ?? 30_000);
        failure(error);
      })
      .finally(() => {
        running = false;
        if (after > Date.now()) retry();
      });
  };
  signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
  window.addEventListener('online', retry, { signal });
  retry();
};
