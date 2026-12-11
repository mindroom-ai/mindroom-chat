import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';
import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline } from '../lib/combineAbortSignals';
import { STATUS_READ_TIMEOUTS } from '../lib/mindroomHttp';
import { MindroomServerError } from '../lib/mindroomRequestError';
import { onClientClose } from '../matrix/client/closeClient';
import type { ClientSessions } from './clientSessions';
import type { MindroomTransport } from './mindroomTransport';

const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
export const INITIAL_DIRECT_BACKOFF_MS = BACKOFF_MS[0]!;
export const isSignInFailoverStatus = (status: number) => status === 403 || status === 503;

export class DirectOriginHealth {
  backoff = { step: 0, retryAt: 0 };

  // Entries are scoped to a route and operation, but a link change invalidates all of them.
  readonly hedgeBackoffs = new Map<string, number>();

  usedHybrid = false;

  linkGeneration = 0;

  private revalidationRequired = false;

  private probe?: { stop: AbortController; pending: Promise<MindroomServerError | undefined> };

  get pendingProbe() {
    return this.probe?.pending;
  }

  get needsRevalidation() {
    const { step, retryAt } = this.backoff;
    return this.revalidationRequired || (step > 0 && Date.now() >= retryAt);
  }

  reset() {
    this.backoff = { step: 0, retryAt: 0 };
    this.revalidationRequired = false;
    this.probe?.stop.abort();
    this.probe = undefined;
  }

  linkChanged() {
    this.linkGeneration += 1;
    const revalidate =
      this.usedHybrid || this.revalidationRequired || this.backoff.step > 0 || !!this.probe;
    this.reset();
    this.hedgeBackoffs.clear();
    this.revalidationRequired = revalidate;
  }

  advanceBackoff(started: DirectOriginHealth['backoff'], probeFailed = false) {
    const now = Date.now();
    // An attempt from an older failure wave cannot advance the schedule, even after expiry.
    if (started !== this.backoff || now < started.retryAt) return;
    this.backoff = {
      retryAt: now + BACKOFF_MS[started.step]!,
      step: Math.min(started.step + 1, BACKOFF_MS.length - 1),
    };
    this.revalidationRequired ||= probeFailed;
  }

  probeReachability(direct: ClientSessions, force = false) {
    if (this.probe) return this.probe.pending;
    const started = this.backoff;
    if (!force && Date.now() < started.retryAt) return undefined;
    const stop = new AbortController();
    const deadline = abortDeadline(STATUS_READ_TIMEOUTS.directTimeoutMs, stop.signal);
    const pending = direct
      .send('/api/plugins', { method: 'GET', signal: deadline.signal })
      .then(
        () => {
          // Any target HTTP response proves reachability; abort the unused response body.
          if (!deadline.signal.aborted) this.reset();
          return undefined;
        },
        (error: unknown) => {
          if (stop.signal.aborted) return undefined;
          // Target HTTP replies resolve; a nonzero error here comes from session acquisition.
          if (
            error instanceof MindroomServerError &&
            error.status !== 0 &&
            !isSignInFailoverStatus(error.status)
          ) {
            this.reset();
            return error;
          }
          this.advanceBackoff(started, true);
          return undefined;
        }
      )
      .finally(() => {
        deadline.stop();
        if (this.probe?.stop === stop) this.probe = undefined;
      });
    this.probe = { stop, pending };
    return pending;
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
  let stopped = false;
  const changed = () => {
    if (!stopped) origins.forEach((health) => health.linkChanged());
  };
  const native = Capacitor.isNativePlatform();
  const window = native ? undefined : globalThis.window;
  window?.addEventListener('online', changed);
  const handle = native
    ? Network.addListener('networkStatusChange', (status) => {
        if (status.connected) changed();
      })
    : undefined;
  void handle?.catch(() => undefined);
  const unregister = onClientClose(mx, () => disposeMindroomTransports(mx));
  const state = {
    routes,
    origins,
    stopWatching: () => {
      stopped = true;
      window?.removeEventListener('online', changed);
      void handle?.then((listener) => listener.remove()).catch(() => undefined);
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
