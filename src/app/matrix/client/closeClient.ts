import type { MatrixClient, Room } from 'matrix-js-sdk';

// A missing entry has no listeners yet. A null entry means the phase has ended.
type Listeners = WeakMap<MatrixClient, Set<() => void> | null>;
const deactivators: Listeners = new WeakMap();
const closers: Listeners = new WeakMap();

export const isClientClosed = (client: MatrixClient): boolean => closers.get(client) === null;

export const isClientDeactivated = (client: MatrixClient): boolean =>
  deactivators.get(client) === null;

const listen = (listeners: Listeners, client: MatrixClient, stop: () => void) => {
  const pending = listeners.get(client);
  if (pending === null) {
    stop();
    return () => undefined;
  }
  const stops = pending ?? new Set<() => void>();
  stops.add(stop);
  listeners.set(client, stops);
  return () => {
    stops.delete(stop);
  };
};

const finish = (
  listeners: Listeners,
  client: MatrixClient,
  beforeNotify?: (mx: MatrixClient) => void
) => {
  const stops = listeners.get(client);
  if (stops === null) return;
  listeners.set(client, null);
  beforeNotify?.(client);
  stops?.forEach((stop) => stop());
  stops?.clear();
};

/** Stops account-facing work as soon as the client starts leaving, or immediately if it left. */
export const onClientDeactivate = (client: MatrixClient, stop: () => void): (() => void) =>
  listen(deactivators, client, stop);

/** Stops outside listeners when the client closes. Runs immediately if already closed. */
export const onClientClose = (client: MatrixClient, stop: () => void): (() => void) =>
  listen(closers, client, stop);

/** The account is leaving, but the client and its transports can still drain teardown requests. */
export const markClientDeactivated = (client: MatrixClient): void => finish(deactivators, client);

/** Deactivation hooks must see a closed client, but run before its pending close hooks. */
export const markClientClosed = (client: MatrixClient): void =>
  finish(closers, client, markClientDeactivated);

// Exact-room access changes can outlive every screen that used the room.
type RoomAccessRevoker = (room?: Room) => void;
const roomAccessRevokers = new WeakMap<MatrixClient, RoomAccessRevoker>();

export const bindRoomAccessRevocation = (client: MatrixClient, revoke: RoomAccessRevoker) => {
  roomAccessRevokers.set(client, revoke);
  return () => {
    if (roomAccessRevokers.get(client) === revoke) roomAccessRevokers.delete(client);
  };
};

export const notifyRoomAccessRevoked = (client: MatrixClient, room?: Room): void =>
  roomAccessRevokers.get(client)?.(room);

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
