import type { MatrixClient } from 'matrix-js-sdk';
import type { MatrixHttpTargetSpec, MindroomCarrier } from '../lib/mindroomHttp';
import { cancelled } from '../lib/mindroomRequestError';
import type { MatrixHttpCarrier } from './matrixHttpTransport';

export const lazyMatrixHttpCarrier = (mx: MatrixClient, initialTarget: MatrixHttpTargetSpec) => {
  let target = initialTarget;
  let closed = false;
  let carrier: MatrixHttpCarrier | undefined;
  const load = async (signal?: AbortSignal | null) => {
    const { MatrixHttpCarrier: Carrier } = await import('./matrixHttpTransport');
    if (closed || signal?.aborted) throw cancelled();
    carrier ??= new Carrier(mx, target);
    return carrier;
  };
  return {
    get advertised() {
      return target.advertised ?? false;
    },
    get hasPeer() {
      return carrier?.hasPeer ?? false;
    },
    async discover(signal, background) {
      const active = carrier ?? (await load(signal));
      if (closed || signal?.aborted) throw cancelled();
      return active.discover(signal, background);
    },
    async send(path, init) {
      const active = carrier ?? (await load(init?.signal));
      if (closed || init?.signal?.aborted) throw cancelled();
      return active.send(path, init);
    },
    async sendNow(path, init) {
      await carrier?.sendNow(path, init);
    },
    update(next: MatrixHttpTargetSpec) {
      target = next;
      carrier?.update(next);
    },
    dispose() {
      closed = true;
      carrier?.dispose();
    },
  } satisfies MindroomCarrier;
};
