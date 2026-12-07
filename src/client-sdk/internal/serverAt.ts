// The `MindroomServer` of an account at a server URL, which `/server`'s hooks give plugins and
// `/fixtures` gives fixture pages. Not a subpath: only the SDK's own modules import it.
import type { MatrixClient } from 'matrix-js-sdk';
import { mindroomTransport, type MindroomTransport } from '../../app/computer/mindroomTransport';
import type { MindroomServer } from '../server';

const knownServers = new WeakMap<MindroomTransport, MindroomServer>();

/** Plugins keep their direct URL, HTTP routes, tokens and websockets. */
export const serverAt = (mx: MatrixClient, apiUrl: string): MindroomServer => {
  const transport = mindroomTransport(mx, { directOrigin: apiUrl });
  const server: MindroomServer = knownServers.get(transport) ?? {
    origin: apiUrl,
    capabilities: transport.capabilities,
    request: <T>(path: string, init?: RequestInit) => transport.request<T>(path, init),
    send: (path, init) => transport.send(path, init),
    openSocket: (path) => transport.openSocket(path),
    token: (options) => transport.token(options),
  };
  knownServers.set(transport, server);
  return server;
};
