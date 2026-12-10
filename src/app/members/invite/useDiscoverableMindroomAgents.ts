import { useEffect, useMemo, useState } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { resolveComputerApiUrl } from '../../computer/api';
import { useComputerServicePreference } from '../../computer/computerServiceSettings';
import { directMindroomTransport, type MindroomTransport } from '../../computer/mindroomTransport';
import { useAgentServerDiscovery } from '../../computer/useAgentServers';
import {
  useRoomMindroomServer,
  useRoomMindroomServerMap,
} from '../../computer/useRoomMindroomServer';
import { useClientConfig } from '../../config/useClientConfig';
import { isRecord } from '../../lib/isRecord';
import { readMindroomJson, readMindroomResponse } from '../../lib/mindroomHttp';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getMxIdServer, isUserId } from '../../matrix/matrix';

const EMPTY: ReadonlySet<string> = new Set();
const CACHE_MS = 30_000;
const UNSUPPORTED_CACHE_MS = 5 * 60_000;
type Cached = { ids: ReadonlySet<string>; expiresAt: number };
type InFlight = {
  controller: AbortController;
  readers: number;
  promise: Promise<ReadonlySet<string>>;
};
type CacheEntry = Cached | InFlight;
const agentsByClient = new WeakMap<MatrixClient, Map<string, CacheEntry>>();

const parseAgentIds = (body: unknown, viewerId: string): ReadonlySet<string> => {
  if (!isRecord(body) || !Array.isArray(body.agents)) return EMPTY;
  const server = getMxIdServer(viewerId);
  const ids = new Set<string>();
  for (const item of body.agents) {
    if (!isRecord(item) || (item.kind !== 'agent' && item.kind !== 'team')) continue;
    const id = item.user_id;
    if (typeof id === 'string' && isUserId(id) && getMxIdServer(id) === server) ids.add(id);
  }
  return ids;
};

const readAgentIds = (
  mx: MatrixClient,
  viewerId: string,
  transport: MindroomTransport,
  signal: AbortSignal
): Promise<ReadonlySet<string>> => {
  const cache = agentsByClient.get(mx) ?? new Map<string, CacheEntry>();
  agentsByClient.set(mx, cache);
  const key = `${viewerId}\0${transport.key}`;
  const entry = cache.get(key);
  if (entry && 'ids' in entry && entry.expiresAt > Date.now()) return Promise.resolve(entry.ids);

  const start = (): InFlight => {
    const controller = new AbortController();
    const promise = readMindroomResponse(
      transport,
      '/api/client/agents',
      { method: 'GET', timeoutMs: 8000, redirect: 'error', signal: controller.signal },
      async (response): Promise<Cached | undefined> => {
        if (response.status === 404 || response.status === 405)
          return { ids: EMPTY, expiresAt: Date.now() + UNSUPPORTED_CACHE_MS };
        if (response.status !== 200) return undefined;
        const ids = parseAgentIds(await readMindroomJson(response), viewerId);
        return { ids, expiresAt: Date.now() + CACHE_MS };
      }
    )
      .catch(() => undefined)
      .then((answer) => {
        if (controller.signal.aborted) return EMPTY;
        if (answer) cache.set(key, answer);
        else cache.delete(key);
        return answer?.ids ?? EMPTY;
      });
    const flight = { controller, promise, readers: 0 };
    cache.set(key, flight);
    return flight;
  };

  const flight = entry && 'promise' in entry ? entry : start();
  flight.readers += 1;
  // A prompt stops its own read immediately; only the last reader cancels a shared request.
  signal.addEventListener(
    'abort',
    () => {
      flight.readers -= 1;
      if (flight.readers === 0 && cache.get(key) === flight) {
        cache.delete(key);
        flight.controller.abort();
      }
    },
    { once: true }
  );
  return flight.promise;
};

/** Viewer-authenticated instance rosters for the invite picker's display, not room trust or grants. */
export const useDiscoverableMindroomAgents = ({ roomId }: Room): ReadonlySet<string> => {
  const mx = useMatrixClient();
  const viewerId = mx.getUserId();
  const deploymentUrl = resolveComputerApiUrl(useClientConfig().mindroom?.computers?.apiUrl);
  const [preference] = useComputerServicePreference();
  const { urls } = useAgentServerDiscovery(); // Only exposes trusted origins once OpenID is bound.
  const { pending, transport } = useRoomMindroomServer(mx, roomId);
  const roomTransport = pending ? undefined : transport;
  const direct = useMemo(
    () =>
      [deploymentUrl, resolveComputerApiUrl(preference ?? undefined), ...urls].flatMap((url) => {
        const route = directMindroomTransport(mx, url);
        return route ? [route] : [];
      }),
    [mx, deploymentUrl, preference, urls]
  );
  const needsCrossRoomMatrix = !pending && !roomTransport && direct.length === 0;
  const roomMap = useRoomMindroomServerMap(mx, needsCrossRoomMatrix);
  const fallback = needsCrossRoomMatrix ? roomMap : undefined;
  const routes = useMemo(() => {
    const candidates = new Map<string, MindroomTransport>();
    const add = (route?: MindroomTransport) => {
      if (route && !candidates.has(route.key)) candidates.set(route.key, route);
    };
    add(roomTransport);
    direct.forEach(add);
    fallback?.forEach((route, id) => {
      if (id !== roomId && route.hasMatrix) add(route);
    });
    return [...candidates.values()];
  }, [roomTransport, direct, fallback, roomId]);

  // Route discovery can rebuild the map on sync without changing any of the transports.
  const [snapshot, setSnapshot] = useState(() => ({
    scope: { mx, viewerId, roomId, routes },
    ids: EMPTY,
  }));
  const { scope } = snapshot;
  const changed =
    scope.mx !== mx ||
    scope.viewerId !== viewerId ||
    scope.roomId !== roomId ||
    scope.routes.length !== routes.length ||
    scope.routes.some((route, i) => route.key !== routes[i]?.key);
  if (changed) setSnapshot({ scope: { mx, viewerId, roomId, routes }, ids: EMPTY });

  useEffect(() => {
    if (!scope.viewerId || !scope.routes.length) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    for (const route of scope.routes) {
      void readAgentIds(scope.mx, scope.viewerId, route, signal).then((ids) => {
        if (signal.aborted || !ids.size) return;
        setSnapshot((prev) =>
          prev.scope === scope ? { scope, ids: new Set([...prev.ids, ...ids]) } : prev
        );
      });
    }
    return () => controller.abort();
  }, [scope]);
  return changed ? EMPTY : snapshot.ids;
};
