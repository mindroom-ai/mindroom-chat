import type { MatrixClient } from 'matrix-js-sdk';
import type { MatrixHttpTargetSpec, MindroomCarrier } from '../lib/mindroomHttp';
import { cancelled } from '../lib/mindroomRequestError';
import type { MatrixHttpCarrier } from './matrixHttpTransport';

export const lazyMatrixHttpCarrier = (mx: MatrixClient, initialTarget: MatrixHttpTargetSpec) => {
  let target = initialTarget;
  let closed = false;
  let carrier: MatrixHttpCarrier | undefined;
  return {
    kind: 'matrix',
    get advertised() {
      return target.advertised ?? false;
    },
    get hasPeer() {
      return carrier?.hasPeer ?? false;
    },
    get mxcSidecar() {
      return carrier?.mxcSidecar ?? false;
    },
    async send(path, init) {
      const { MatrixHttpCarrier: Carrier } = await import('./matrixHttpTransport');
      if (closed) throw cancelled();
      carrier ??= new Carrier(mx, target);
      return carrier.send(path, init);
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
