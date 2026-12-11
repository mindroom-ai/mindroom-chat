import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline } from '../lib/combineAbortSignals';
import { isMindroomAbort, MindroomServerError } from '../lib/mindroomRequestError';
import { onClientClose } from '../matrix/client/closeClient';
import type { ClientSessions } from './clientSessions';
import type { MindroomTransport } from './mindroomTransport';

const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
export const INITIAL_DIRECT_BACKOFF_MS = BACKOFF_MS[0]!;

export class DirectOriginHealth {
  backoff = { step: 0, retryAt: 0 };

  private probe?: { stop: AbortController; pending: Promise<void> };

  get pendingProbe() {
    return this.probe?.pending;
  }

  reset() {
    this.backoff = { step: 0, retryAt: 0 };
    this.probe?.stop.abort();
    this.probe = undefined;
  }

  advanceBackoff(started: DirectOriginHealth['backoff']) {
    const now = Date.now();
    // An attempt from an older failure wave cannot advance the schedule, even after expiry.
    if (started !== this.backoff || now < started.retryAt) return;
    this.backoff = {
      retryAt: now + BACKOFF_MS[started.step]!,
      step: Math.min(started.step + 1, BACKOFF_MS.length - 1),
    };
  }

  probeReachability(direct: ClientSessions) {
    const started = this.backoff;
    if (this.probe || Date.now() < started.retryAt) return;
    const stop = new AbortController();
    const deadline = abortDeadline(8_000, stop.signal);
    const pending = direct
      .send('/api/plugins', { method: 'GET', signal: deadline.signal })
      .then(
        () => {
          // Any target HTTP response proves reachability; abort the unused response body.
          if (!deadline.signal.aborted) this.reset();
        },
        (error: unknown) => {
          if (
            !stop.signal.aborted &&
            (deadline.expired() ||
              error instanceof TypeError ||
              (error instanceof MindroomServerError &&
                !isMindroomAbort(error) &&
                (error.status === 0 || error.status === 503)))
          )
            this.advanceBackoff(started);
        }
      )
      .finally(() => {
        deadline.stop();
        if (this.probe?.stop === stop) this.probe = undefined;
      });
    this.probe = { stop, pending };
  }
}

type ClientTransports = {
  routes: Map<string, MindroomTransport>;
  origins: Map<string, DirectOriginHealth>;
  stopWatching: () => void;
};
export const mindroomTransports = new WeakMap<MatrixClient, ClientTransports>();

export const clientMindroomTransports = (mx: MatrixClient) => {
  const existing = mindroomTransports.get(mx);
  if (existing) return existing;
  const routes = new Map<string, MindroomTransport>();
  const origins = new Map<string, DirectOriginHealth>();
  const reset = () => {
    origins.forEach((health) => health.reset());
    routes.forEach((transport) => transport.resetHedgeBackoffs());
  };
  const window = globalThis.window;
  window?.addEventListener('online', reset);
  const unregister = onClientClose(mx, () => disposeMindroomTransports(mx));
  const state = {
    routes,
    origins,
    stopWatching: () => {
      window?.removeEventListener('online', reset);
      unregister();
    },
  };
  mindroomTransports.set(mx, state);
  return state;
};

export const disposeMindroomTransports = (mx: MatrixClient) => {
  const state = mindroomTransports.get(mx);
  mindroomTransports.delete(mx);
  state?.stopWatching();
  state?.origins.forEach((health) => health.reset());
  state?.routes.forEach((transport) => transport.dispose());
};

export const flushMindroomBeforeRevoke = async (mx: MatrixClient, timeoutMs = 2000) => {
  await Promise.all(
    [...(mindroomTransports.get(mx)?.routes.values() ?? [])].map((t) =>
      t.flushBeforeRevoke(timeoutMs)
    )
  );
};
