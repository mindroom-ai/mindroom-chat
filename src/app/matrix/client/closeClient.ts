import type { MatrixClient } from 'matrix-js-sdk';

const deactivatedClients = new WeakSet<MatrixClient>();
const closedClients = new WeakSet<MatrixClient>();
type Listeners = WeakMap<MatrixClient, Set<() => void>>;
const deactivators: Listeners = new WeakMap();
const closers: Listeners = new WeakMap();

export const isClientClosed = (client: MatrixClient): boolean => closedClients.has(client);

/** The account is leaving, but the client and its transports can still drain teardown requests. */
export const markClientDeactivated = (client: MatrixClient): void => {
  if (deactivatedClients.has(client)) return;
  deactivatedClients.add(client);
  notify(deactivators, client);
};

export const isClientDeactivated = (client: MatrixClient): boolean =>
  deactivatedClients.has(client) || isClientClosed(client);

const listen = (listeners: Listeners, client: MatrixClient, ended: boolean, stop: () => void) => {
  if (ended) {
    stop();
    return () => undefined;
  }
  const stops = listeners.get(client) ?? new Set<() => void>();
  stops.add(stop);
  listeners.set(client, stops);
  return () => {
    stops.delete(stop);
  };
};

const notify = (listeners: Listeners, client: MatrixClient) => {
  const stops = listeners.get(client);
  listeners.delete(client);
  stops?.forEach((stop) => stop());
  stops?.clear();
};

/** Stops account-facing work as soon as the client starts leaving, or immediately if it left. */
export const onClientDeactivate = (client: MatrixClient, stop: () => void): (() => void) =>
  listen(deactivators, client, isClientDeactivated(client), stop);

/** Stops outside listeners when the client closes. Runs immediately if already closed. */
export const onClientClose = (client: MatrixClient, stop: () => void): (() => void) =>
  listen(closers, client, isClientClosed(client), stop);

export const markClientClosed = (client: MatrixClient): void => {
  if (isClientClosed(client)) return;
  closedClients.add(client);
  markClientDeactivated(client);
  notify(closers, client);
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
