// The room transport adapters that `/server`'s hooks give plugins, and the direct server adapter
// that `/fixtures` gives fixture pages. Not a subpath: only the SDK's own modules import it.
import { Kind, OperationTypeNode, parse, type OperationDefinitionNode } from 'graphql';
import type { MatrixClient } from 'matrix-js-sdk';
import { mindroomTransport, type MindroomTransport } from '../../app/computer/mindroomTransport';
import { isRecord } from '../../app/lib/isRecord';
import type { MindroomHttp, MindroomServer } from '../server';

const knownServers = new WeakMap<MindroomTransport, Map<string, MindroomServer>>();
const knownHttp = new WeakMap<MindroomTransport, MindroomHttp>();

const isGithubGraphqlRead = (body: unknown): boolean => {
  if (!isRecord(body) || typeof body.query !== 'string' || !body.query.trim()) return false;
  let operation: OperationDefinitionNode | undefined;
  for (const definition of parse(body.query, { noLocation: true }).definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) continue;
    if (
      definition.kind !== Kind.OPERATION_DEFINITION ||
      definition.operation !== OperationTypeNode.QUERY ||
      operation
    )
      return false;
    operation = definition;
  }
  const { operationName } = body;
  return (
    !!operation &&
    (operationName == null ||
      (typeof operationName === 'string' && operationName === operation.name?.value))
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

export const httpForTransport = (transport: MindroomTransport): MindroomHttp => {
  const http: MindroomHttp = knownHttp.get(transport) ?? {
    key: transport.key,
    request: <T>(path: string, init?: RequestInit) =>
      transport.request<T>(path, pluginRequestInit(path, init)),
    send: (path, init) => transport.send(path, pluginRequestInit(path, init)),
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
