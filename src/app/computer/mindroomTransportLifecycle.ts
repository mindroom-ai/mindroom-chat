import type { MatrixClient } from 'matrix-js-sdk';
import type { MindroomTransport } from './mindroomTransport';

export const mindroomTransports = new WeakMap<MatrixClient, Map<string, MindroomTransport>>();

export const disposeMindroomTransports = (mx: MatrixClient) => {
  const transports = mindroomTransports.get(mx);
  mindroomTransports.delete(mx);
  transports?.forEach((transport) => transport.dispose());
};

export const flushMindroomBeforeRevoke = async (mx: MatrixClient, timeoutMs = 2000) => {
  await Promise.all(
    [...(mindroomTransports.get(mx)?.values() ?? [])].map((t) => t.flushBeforeRevoke(timeoutMs))
  );
};
