// The room transport adapters that `/server`'s hooks give plugins, and the direct server adapter
// that `/fixtures` gives fixture pages. Not a subpath: only the SDK's own modules import it.
import { Kind, OperationTypeNode, parse } from 'graphql';
import type { MatrixClient } from 'matrix-js-sdk';
import type { DispatchAuthority } from '../../app/computer/clientSessions';
import { mindroomTransport, type MindroomTransport } from '../../app/computer/mindroomTransport';
import { isRecord } from '../../app/lib/isRecord';
import type { MindroomHttp, MindroomServer } from '../server';

const knownServers = new WeakMap<MindroomTransport, Map<string, MindroomServer>>();
const knownHttp = new WeakMap<MindroomTransport, MindroomHttp>();

const isGithubGraphqlRead = (body: unknown): boolean => {
  if (!isRecord(body) || typeof body.query !== 'string' || !body.query.trim()) return false;
  const definitions = parse(body.query, { noLocation: true }).definitions.filter(
    (definition) => definition.kind !== Kind.FRAGMENT_DEFINITION
  );
  const [operation] = definitions;
  const { operationName } = body;
  return (
    definitions.length === 1 &&
    operation?.kind === Kind.OPERATION_DEFINITION &&
    operation.operation === OperationTypeNode.QUERY &&
    (operationName == null || operationName === operation.name?.value)
  );
};

const readOnlyGithubPath = (path: string, { method, body }: RequestInit): string | undefined => {
  if (
    path !== '/api/github/request' ||
    method?.toUpperCase() !== 'POST' ||
    typeof body !== 'string'
  )
    return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed)) return undefined;
    if (
      parsed.method === 'GET' &&
      typeof parsed.path === 'string' &&
      parsed.path.startsWith('/repos/') &&
      parsed.body == null
    )
      return parsed.path;
    if (parsed.method === 'POST' && parsed.path === '/graphql' && isGithubGraphqlRead(parsed.body))
      return parsed.path;
  } catch {
    // Malformed JSON or GraphQL is not replayable.
  }
  return undefined;
};

// Classify the exact snapshot we send, ignoring any extra replay flags from plugins.
const pluginRequestInit = (path: string, init?: RequestInit) => {
  const snapshot = { ...init };
  return {
    ...snapshot,
    idempotent: false,
    githubProxyReadPath: readOnlyGithubPath(path, snapshot),
  };
};

const transportHttp = (
  transport: MindroomTransport,
  authorize?: DispatchAuthority
): MindroomHttp => ({
  key: transport.key,
  request: <T>(path: string, init?: RequestInit) =>
    transport.request<T>(path, pluginRequestInit(path, init), authorize),
  send: (path, init) => transport.send(path, pluginRequestInit(path, init), authorize),
});

export const httpForTransport = (transport: MindroomTransport): MindroomHttp => {
  const http = knownHttp.get(transport) ?? transportHttp(transport);
  knownHttp.set(transport, http);
  return http;
};

const transportServer = (
  transport: MindroomTransport,
  origin: string,
  authorize?: DispatchAuthority
): MindroomServer => {
  const { request, send } = authorize
    ? transportHttp(transport, authorize)
    : httpForTransport(transport);
  return {
    origin,
    request,
    send,
    openSocket: (path) => transport.openSocket(path, authorize),
    token: (options) => transport.token(options, authorize),
  };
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
  const server = transportServer(transport, origin);
  servers.set(origin, server);
  return server;
};

/** Account-level deployment routes, fixture pages and per-agent computer servers stay direct. */
export const serverAt = (
  mx: MatrixClient,
  apiUrl: string,
  authorize?: DispatchAuthority
): MindroomServer => {
  const transport = mindroomTransport(mx, { directOrigin: apiUrl });
  return authorize
    ? transportServer(transport, apiUrl, authorize)
    : serverForTransport(transport, apiUrl);
};
