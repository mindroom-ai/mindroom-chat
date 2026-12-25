import { RecallProviderError, type RecallProvider } from './recallProvider';

/** Own the backoff for both initial connection and failures on an established provider. */
export const startRecallConnection = (
  connect: (checkEmbed: boolean) => Promise<RecallProvider>,
  authorized: () => boolean,
  ready: (provider: RecallProvider) => void,
  failure: (error: unknown) => void,
  signal: AbortSignal
) => {
  let retryAt: number | undefined = 0;
  let parkedUntil: number | undefined;
  let timer: number | undefined;
  let attempts = 0;
  let quotaRetries = 0;
  let checkEmbed = false;
  const current = () => !signal.aborted && authorized();
  const failed = (error: unknown) => {
    if (!current()) return;
    failure(error);
    if (!(error instanceof RecallProviderError) || error.state !== 'paused') return;
    const quota = error.retryAfterMs;
    if (quota === undefined && attempts >= 3) {
      parkedUntil = Date.now() + 30_000;
      return;
    }
    // Quota responses are explicit retry instructions. Honor them without burning the finite
    // network retry budget, but back off repeated short (or zero) Retry-After responses.
    const delay =
      quota === undefined
        ? 1000 * 4 ** attempts++
        : Math.max(quota, Math.min(60_000, 700 * 4 ** quotaRetries++));
    retryAt = Date.now() + delay;
    retry();
  };
  const retry = () => {
    window.clearTimeout(timer);
    if (retryAt === undefined || !current() || !navigator.onLine) return;
    const wait = retryAt - Date.now();
    if (wait > 0) {
      timer = window.setTimeout(retry, Math.min(2147483647, wait));
      return;
    }
    retryAt = undefined;
    void connect(checkEmbed)
      .then((provider) => {
        if (current()) ready(provider);
      })
      .catch(failed);
  };
  signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
  const request = (networkReturned: boolean) => {
    if (parkedUntil !== undefined && current()) {
      retryAt = networkReturned ? 0 : parkedUntil;
      parkedUntil = undefined;
      attempts = 0;
    }
    retry();
  };
  window.addEventListener('online', () => request(true), { signal });
  retry();
  return {
    request: () => request(false),
    failed: (error: unknown) => {
      checkEmbed =
        error instanceof RecallProviderError &&
        error.state === 'paused' &&
        error.retryAfterMs === undefined;
      failed(error);
    },
    succeeded: () => {
      attempts = 0;
      quotaRetries = 0;
    },
  };
};
