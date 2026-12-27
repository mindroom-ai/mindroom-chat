import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { ClientConfig, ClientConfigAuthority } from '../config/useClientConfig';
import { resolveComputerApiUrl } from './api';

/** Each MindRoom agent's server in a room, as state keyed by the agent's own user ID. */
export const MINDROOM_SERVER_EVENT = 'io.mindroom.server';

export type MatrixHttpHint = { v: 1; deviceId?: string };

export type AgentServer = {
  agentUserId: string;
  apiUrl?: string;
  computer?: boolean;
  matrixHttp?: MatrixHttpHint;
  recall?: true;
  ts: number;
};

/** Read one agent's server from state `agentRoomState` already checked the agent published about itself. */
export const parseAgentServer = (event: MatrixEvent): AgentServer | undefined => {
  const { api_origin: origin, computer, matrix_http, recall } = event.getContent();
  const apiUrl = typeof origin === 'string' ? resolveComputerApiUrl(origin) : undefined;
  const name: unknown = matrix_http?.device_id;
  const matrixHttp: MatrixHttpHint | undefined =
    matrix_http?.v === 1
      ? {
          v: 1,
          ...(typeof name === 'string' && name.length && name.length <= 255
            ? { deviceId: name }
            : {}),
        }
      : undefined;
  if (!apiUrl && !matrixHttp) return undefined;
  return {
    agentUserId: event.getSender()!,
    apiUrl,
    ...(typeof computer === 'boolean' ? { computer } : {}),
    ...(matrixHttp ? { matrixHttp } : {}),
    ...(recall?.v === 1 ? { recall: true } : {}),
    ts: event.getTs(),
  };
};

/** The servers the agents' state names, newest first. */
export const selectAgentServers = (events: MatrixEvent[]): AgentServer[] =>
  events.flatMap((event) => parseAgentServer(event) ?? []).sort((a, b) => b.ts - a.ts);

/** Whether an origin is this device itself, which a published server must not be for a phone. */
export const isLoopbackOrigin = (origin: string): boolean => {
  // A trailing dot names the same host, as in localhost.
  const hostname = new URL(origin).hostname.replace(/\.$/, '');
  // URL parsing writes an IPv4-mapped address in hex, so 127.0.0.0/8 is [::ffff:7f00:0] to
  // [::ffff:7fff:ffff]; [::ffff:7f0:1] is 7.240.0.1.
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(hostname) ||
    /^127(\.\d{1,3}){3}$/.test(hostname)
  );
};

/** Each distinct server origin, newest first. */
export const distinctServerUrls = (servers: AgentServer[]): string[] => [
  ...new Set([...servers].sort((a, b) => b.ts - a.ts).flatMap((server) => server.apiUrl ?? [])),
];

/** Use cached deployment trust offline, but never in preference to a fresh config. */
export const chosenServerComputers = (
  shown: ClientConfig | undefined,
  authority: ClientConfigAuthority
) => (typeof authority === 'object' ? authority : shown)?.mindroom?.computers;

/**
 * The origins a published server must be on to count as one: the configured server
 * (`mindroom.computers.apiUrl`) and those `mindroom.computers.trustedApiUrls` lists, since any
 * account on the homeserver named like an agent can publish one. Undefined while neither is set,
 * as in a client for any deployment, which has nothing to check a published origin against; a
 * list that is not an array trusts none of its entries.
 */
export const trustedServerOrigins = (
  computers: NonNullable<ClientConfig['mindroom']>['computers']
): Set<string> | undefined => {
  const apiUrl = resolveComputerApiUrl(
    typeof computers?.apiUrl === 'string' ? computers.apiUrl : undefined
  );
  const listed: unknown = computers?.trustedApiUrls;
  if (!apiUrl && listed === undefined) return undefined;
  const urls: unknown[] = Array.isArray(listed) ? [apiUrl, ...listed] : [apiUrl];
  return new Set(
    urls.flatMap((url) => (typeof url === 'string' && resolveComputerApiUrl(url)) || [])
  );
};

let warnedUnchecked = false;

/** The published servers on the trusted list; all of them, with a warning, without a list. */
export const trustedServers = (
  servers: AgentServer[],
  trusted: Set<string> | undefined
): (AgentServer & { apiUrl: string })[] => {
  const direct = servers.filter(
    (server): server is AgentServer & { apiUrl: string } => !!server.apiUrl
  );
  if (trusted) return direct.filter((server) => trusted.has(server.apiUrl));
  if (direct.length > 0 && !warnedUnchecked) {
    warnedUnchecked = true;
    console.warn(
      'MindRoom servers that agents publish are used unchecked: config.json sets no usable mindroom.computers.apiUrl and no mindroom.computers.trustedApiUrls.'
    );
  }
  return direct;
};
