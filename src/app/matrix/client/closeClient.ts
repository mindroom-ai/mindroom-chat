import type { MatrixClient } from 'matrix-js-sdk';

const deactivatedClients = new WeakSet<MatrixClient>();
const closedClients = new WeakSet<MatrixClient>();
const closers = new WeakMap<MatrixClient, Set<() => void>>();

export const isClientClosed = (client: MatrixClient): boolean => closedClients.has(client);

/** The account is leaving, but the client and its transports can still drain teardown requests. */
export const markClientDeactivated = (client: MatrixClient): void => {
  deactivatedClients.add(client);
};

export const isClientDeactivated = (client: MatrixClient): boolean =>
  deactivatedClients.has(client) || isClientClosed(client);

/**
 * Has `stop` called when the page is done with the client (`markClientClosed`): for a listener outside
 * the client that reaches it, which would keep the client in memory and act on it after that.
 * Runs immediately on a closed client; the return value cancels a pending hook.
 */
export const onClientClose = (client: MatrixClient, stop: () => void): (() => void) => {
  if (isClientClosed(client)) {
    stop();
    return () => undefined;
  }
  const stops = closers.get(client) ?? new Set<() => void>();
  stops.add(stop);
  closers.set(client, stops);
  return () => {
    stops.delete(stop);
  };
};

export const markClientClosed = (client: MatrixClient): void => {
  if (isClientClosed(client)) return;
  closedClients.add(client);
  const stops = closers.get(client);
  closers.delete(client);
  stops?.forEach((stop) => stop());
  stops?.clear();
};

/**
 * Stops a client the page is done with and closes its sync store. `stopClient` alone leaves the
 * store's IndexedDB connection open, and with it the store's copy of the synced data, for the
 * rest of the page's life: once per account switch or retry. First it stops what listens to the
 * client from outside it (`onClientClose`).
 *
 * Closing keeps the data. A save that comes after it fails on the closed connection, which the
 * store answers by leaving the database as it is.
 */
export const closeClient = (client: MatrixClient): void => {
  markClientClosed(client);
  client.stopClient();
  Promise.resolve(client.store?.destroy?.()).catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.warn('[client] could not close the sync store', error);
  });
};
