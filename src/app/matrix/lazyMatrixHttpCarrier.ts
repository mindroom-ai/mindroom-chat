import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline, combineAbortSignals } from '../lib/combineAbortSignals';
import {
  isMindroomReadRequest,
  type DispatchAuthority,
  type MatrixHttpTargetSpec,
  type MindroomCarrier,
} from '../lib/mindroomHttp';
import { cancelled, noAnswer, untilAborted } from '../lib/mindroomRequestError';
import type { MatrixHttpCarrier } from './matrixHttpTransport';

const timedOut = () => noAnswer('MindRoom Matrix HTTP request timed out.');

export const lazyMatrixHttpCarrier = (mx: MatrixClient, initialTarget: MatrixHttpTargetSpec) => {
  let target = initialTarget;
  const stop = new AbortController();
  let carrier: MatrixHttpCarrier | undefined;
  const load = async (caller?: AbortSignal | null) => {
    const { signal, cleanup } = combineAbortSignals(stop.signal, caller);
    try {
      const { MatrixHttpCarrier: Carrier } = await untilAborted(
        import('./matrixHttpTransport'),
        signal
      );
      if (signal.aborted) throw cancelled();
      carrier ??= new Carrier(mx, target);
      return carrier;
    } finally {
      cleanup();
    }
  };
  return {
    get advertised() {
      return target.advertised ?? false;
    },
    get hasPeer() {
      return carrier?.hasPeer ?? false;
    },
    get peerEpoch() {
      return carrier?.peerEpoch;
    },
    async discover(signal, background) {
      const active = carrier ?? (await load(signal));
      if (stop.signal.aborted || signal?.aborted) throw cancelled();
      return active.discover(signal, background);
    },
    async send(path, init, ...authority: [authorize?: DispatchAuthority]) {
      if (stop.signal.aborted || init?.signal?.aborted) throw cancelled();
      if (!carrier && init && !isMindroomReadRequest(init) && Number.isFinite(init.timeoutMs)) {
        const startedAt = Date.now();
        const requested = Math.trunc(init.timeoutMs!);
        if (requested <= 0) throw timedOut();
        const deadline = abortDeadline(requested, init.signal);
        let active: MatrixHttpCarrier;
        try {
          active = await load(deadline.signal);
        } catch (error) {
          if (stop.signal.aborted || init.signal?.aborted) throw cancelled();
          if (deadline.expired()) throw timedOut();
          throw error;
        } finally {
          deadline.stop();
        }
        if (stop.signal.aborted || init.signal?.aborted) throw cancelled();
        const remaining = requested - (Date.now() - startedAt);
        if (remaining <= 0) throw timedOut();
        return active.send(path, { ...init, timeoutMs: remaining }, ...authority);
      }
      const active = carrier ?? (await load(init?.signal));
      if (stop.signal.aborted || init?.signal?.aborted) throw cancelled();
      return active.send(path, init, ...authority);
    },
    async sendNow(path, init) {
      await carrier?.sendNow(path, init);
    },
    update(next: MatrixHttpTargetSpec) {
      target = next;
      carrier?.update(next);
    },
    dispose() {
      stop.abort();
      carrier?.dispose();
    },
  } satisfies MindroomCarrier;
};
