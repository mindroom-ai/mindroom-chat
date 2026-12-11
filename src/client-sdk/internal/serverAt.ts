// The room transport adapters that `/server`'s hooks give plugins, and the direct server adapter
// that `/fixtures` gives fixture pages. Not a subpath: only the SDK's own modules import it.
import type { MatrixClient } from 'matrix-js-sdk';
import { mindroomTransport, type MindroomTransport } from '../../app/computer/mindroomTransport';
import type { MindroomHttp, MindroomServer } from '../server';

const knownServers = new WeakMap<MindroomTransport, Map<string, MindroomServer>>();
const knownHttp = new WeakMap<MindroomTransport, MindroomHttp>();

// Only app-owned requests can opt into replay, even if a plugin passes extra fields.
const pluginRequestInit = (init?: RequestInit) => ({ ...init, idempotent: false });

export const httpForTransport = (transport: MindroomTransport): MindroomHttp => {
  const http: MindroomHttp = knownHttp.get(transport) ?? {
    key: transport.key,
    request: <T>(path: string, init?: RequestInit) =>
      transport.request<T>(path, pluginRequestInit(init)),
    send: (path, init) => transport.send(path, pluginRequestInit(init)),
  };
  knownHttp.set(transport, http);
  return http;
};

export const serverForTransport = (
  transport: MindroomTransport,
  origin: string
): MindroomServer => {
  let servers = knownServers.get(transport);
  if (!servers) {
    servers = new Map();
    knownServers.set(transport, servers);
  }
  const known = servers.get(origin);
  if (known) return known;
  const { request, send } = httpForTransport(transport);
  const server: MindroomServer = {
    origin,
    request,
    send,
    openSocket: (path) => transport.openSocket(path),
    token: (options) => transport.token(options),
  };
  servers.set(origin, server);
  return server;
};

/** Fixture pages and per-agent computer servers stay direct. */
export const serverAt = (mx: MatrixClient, apiUrl: string): MindroomServer =>
  serverForTransport(mindroomTransport(mx, { directOrigin: apiUrl }), apiUrl);
