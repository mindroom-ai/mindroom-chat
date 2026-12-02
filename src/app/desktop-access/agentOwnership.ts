import { useEffect, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { getClientConfig } from '../config/useClientConfig';
import {
  checkLocalMindroomAgents,
  getLocalMindroomConnections,
  LocalMindroomApiError,
  requestMatrixOpenIdToken,
} from '../local-mindroom/api';
import {
  onLocalMindroomConnectionsChanged,
  resolveProvisioningRequest,
} from '../local-mindroom/provisioning';
import { getMxIdLocalPart, getMxIdServer } from '../matrix/matrix';
import { AGENT_USERNAME_PREFIX } from '../matrix/protocol/agentIdentity';
import { isDesktopAgentCandidate } from './desktopAccessHelpers';

const NAMESPACE_RE = /^[a-z0-9]{4,32}$/;
const PROVISIONED_NAMESPACE_RE = /^(?:[abcdefghjkmnpqrstuvwxyz23456789]{8}|[0-9a-f]{8})$/;
const POLICY_TTL = 5 * 60_000;
const ERROR_TTL = 15_000;
const UNOWNED = 'This agent does not belong to your linked Local MindRoom installations.';

type Policy =
  | { kind: 'enforced'; namespaces: Map<string, string>; hasExemptConnection: boolean }
  | { kind: 'unmanaged' }
  | { kind: 'error'; error: unknown };

type OwnedAgent = {
  owned: true;
  source: 'namespace' | 'exempt' | 'unmanaged';
  matchedNamespace?: string;
  installName?: string;
};

type ReadOptions = { maxAgeMs?: number; retryErrors?: boolean; forceRefresh?: boolean };

const requestContext = (mx: MatrixClient) => {
  const userId = mx.getUserId();
  const baseUrl = mx.getHomeserverUrl();
  const accessToken = mx.getAccessToken() ?? undefined;
  if (!userId || !baseUrl || !accessToken) throw new Error('Account is no longer signed in.');
  const { origin: sessionOrigin, protocol } = new URL(baseUrl);
  if (protocol !== 'https:' && protocol !== 'http:') throw new Error('Invalid homeserver URL.');
  const hosted = getMxIdServer(userId)?.toLowerCase() === 'mindroom.chat';
  const sidebar = getClientConfig()?.sidebar;
  const override = sidebar?.mindRoomProvisioningUrl;
  const { canAuthenticate, provisioningBaseUrl } = resolveProvisioningRequest({
    sessionHomeserverUrl: baseUrl,
    provisioningOverrideUrl: override,
    accessToken,
  });
  const provisioning = hosted
    ? (canAuthenticate && provisioningBaseUrl) || sessionOrigin
    : canAuthenticate && sidebar?.showMindRoom !== false
      ? provisioningBaseUrl
      : undefined;
  const key = `${userId}\0${sessionOrigin}\0${provisioning ?? ''}`;
  return { key, userId, baseUrl, accessToken, provisioning, required: hosted || Boolean(override) };
};
type Context = ReturnType<typeof requestContext>;

const notFound = (cause: unknown, signal: AbortSignal) =>
  !signal.aborted && cause instanceof LocalMindroomApiError && cause.status === 404;

// The deadline also bounds native HTTP, which cannot cancel a request already in progress.
const withDeadline = async <T>(work: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal) => {
  const timeout = AbortSignal.timeout(8_000);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  signal.throwIfAborted();
  let abort = () => {};
  try {
    const cancelled = new Promise<never>((_, reject) => {
      abort = () =>
        reject(
          signal.reason instanceof Error ? signal.reason : new Error('Ownership check cancelled.')
        );
      signal.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([work(signal), cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
};

const loadPolicy = async (context: Context, signal: AbortSignal): Promise<Policy> => {
  if (!context.provisioning) return { kind: 'unmanaged' };
  const token = await requestMatrixOpenIdToken(context, undefined, signal);
  let response;
  try {
    response = await getLocalMindroomConnections(token, context.provisioning, undefined, signal);
  } catch (cause) {
    if (!context.required && notFound(cause, signal)) return { kind: 'unmanaged' };
    throw cause;
  }
  if (!Array.isArray(response?.connections)) throw new Error('Invalid Local MindRoom connections.');
  const namespaces = new Map<string, string>();
  let hasExemptConnection = false;
  for (const connection of response.connections) {
    if (connection.revoked_at != null || connection.revokedAt != null) continue;
    const { namespace, client_name: name } = connection;
    if (namespace === '') {
      hasExemptConnection = true;
      continue;
    }
    const ns = typeof namespace === 'string' ? namespace.trim().toLowerCase() : '';
    if (!NAMESPACE_RE.test(ns)) throw new Error('Invalid Local MindRoom namespace.');
    namespaces.set(ns, typeof name === 'string' ? name.trim() : '');
  }
  return { kind: 'enforced', namespaces, hasExemptConnection };
};

type CacheEntry = {
  required: boolean;
  pending: Promise<Policy>;
  settled?: { policy: Policy; at: number };
};
const cache = new Map<string, CacheEntry>();
const listeners = new Set<(userId?: string) => void>();

export const invalidateAgentOwnershipCache = (userId?: string): void => {
  if (userId === undefined) cache.clear();
  else for (const key of cache.keys()) if (key.startsWith(`${userId}\0`)) cache.delete(key);
  listeners.forEach((listener) => listener(userId));
};
export const clearAgentOwnershipCache = (): void => cache.clear();
onLocalMindroomConnectionsChanged(invalidateAgentOwnershipCache);

const readPolicy = (
  context: Context,
  { maxAgeMs = POLICY_TTL, retryErrors }: ReadOptions
): Promise<Policy> => {
  const cached = cache.get(context.key);
  if (maxAgeMs !== 0 && cached?.required === context.required) {
    const settled = cached.settled;
    if (!settled) return cached.pending;
    const { policy, at } = settled;
    const ttl =
      policy.kind === 'unmanaged'
        ? Infinity
        : policy.kind === 'error'
          ? retryErrors
            ? 0
            : ERROR_TTL
          : Math.min(maxAgeMs, POLICY_TTL);
    if (Date.now() - at < ttl) return cached.pending;
  }
  const pending = withDeadline((signal) => loadPolicy(context, signal)).catch(
    (error: unknown): Policy => ({ kind: 'error', error })
  );
  if (maxAgeMs !== 0) {
    const entry: CacheEntry = { required: context.required, pending };
    cache.set(context.key, entry);
    void pending.then((policy) => {
      entry.settled = { policy, at: Date.now() };
    });
  }
  return pending;
};

const checkAgentOwnership = async (
  context: Context,
  policy: Policy,
  agentUserId: string,
  signal: AbortSignal
): Promise<OwnedAgent | { owned: false }> => {
  signal.throwIfAborted();
  const localpart = getMxIdLocalPart(agentUserId)?.toLowerCase();
  if (!localpart || !isDesktopAgentCandidate(agentUserId, context.userId)) return { owned: false };
  if (policy.kind === 'error')
    throw new Error('Could not verify agent ownership.', { cause: policy.error });
  if (policy.kind === 'unmanaged') return { owned: true, source: 'unmanaged' };
  const rest = localpart.slice(AGENT_USERNAME_PREFIX.length);
  for (const [ns, name] of policy.namespaces) {
    if (rest.endsWith(`_${ns}`) && rest.length > ns.length + 1)
      return {
        owned: true,
        source: 'namespace',
        matchedNamespace: ns,
        installName: name || undefined,
      };
  }
  if (!policy.hasExemptConnection) return { owned: false };
  const tail = rest.slice(rest.lastIndexOf('_') + 1);
  if (tail !== rest && NAMESPACE_RE.test(tail)) {
    const token = await requestMatrixOpenIdToken(context, undefined, signal);
    try {
      const res = await checkLocalMindroomAgents(
        [localpart],
        token,
        context.provisioning,
        undefined,
        signal
      );
      if (!Array.isArray(res?.owned_usernames))
        throw new Error('Invalid Local MindRoom agent check.');
      if (!res.owned_usernames.some((u) => typeof u === 'string' && u.toLowerCase() === localpart))
        return { owned: false };
    } catch (cause) {
      if (!notFound(cause, signal)) throw cause;
      if (PROVISIONED_NAMESPACE_RE.test(tail)) return { owned: false };
    }
  }
  return { owned: true, source: 'exempt' };
};

export const requireOwnedAgent = async (
  mx: MatrixClient,
  agentUserId: string,
  { forceRefresh, signal: caller }: { forceRefresh?: boolean; signal?: AbortSignal } = {}
): Promise<OwnedAgent> => {
  const context = requestContext(mx);
  if (!isDesktopAgentCandidate(agentUserId, context.userId)) throw new Error(UNOWNED);
  return withDeadline(async (signal) => {
    const policy = forceRefresh ? await loadPolicy(context, signal) : await readPolicy(context, {});
    const result = await checkAgentOwnership(context, policy, agentUserId, signal);
    if (!result.owned) throw new Error(UNOWNED);
    return result;
  }, caller);
};

type Candidate = { userId: string };
type OwnershipView =
  | { kind: 'loading' | 'error'; owned?: undefined }
  | { kind: 'ready'; owned: ReadonlyMap<string, OwnedAgent> };

export function useAgentOwnership(
  mx: MatrixClient,
  candidates: readonly Candidate[],
  {
    enabled = true,
    maxAgeMs = POLICY_TTL,
    retryErrors = false,
  }: ReadOptions & { enabled?: boolean } = {}
): OwnershipView & { retry: () => void } {
  const [result, setResult] = useState<{
    mx: MatrixClient;
    candidates: readonly Candidate[];
    view: OwnershipView;
  }>();
  useEffect(() => {
    if (!enabled || candidates.length === 0) return undefined;
    let current: AbortController;
    const load = () => {
      current?.abort();
      const controller = new AbortController();
      current = controller;
      const publish = (view: OwnershipView) => {
        if (!controller.signal.aborted) setResult({ mx, candidates, view });
      };
      publish({ kind: 'loading' });
      void withDeadline(async (signal) => {
        const context = requestContext(mx);
        const eligible = candidates.filter(({ userId }) =>
          isDesktopAgentCandidate(userId, context.userId)
        );
        const owned = new Map<string, OwnedAgent>();
        if (eligible.length > 0) {
          const policy = await readPolicy(context, { maxAgeMs, retryErrors });
          await Promise.all(
            eligible.map(async ({ userId }) => {
              const ownership = await checkAgentOwnership(context, policy, userId, signal);
              if (ownership.owned) owned.set(userId, ownership);
            })
          );
        }
        return owned;
      }, controller.signal).then(
        (owned) => publish({ kind: 'ready', owned }),
        () => publish({ kind: 'error' })
      );
    };
    const refresh = (userId?: string) => {
      if (userId === undefined || userId === mx.getUserId()) load();
    };
    listeners.add(refresh);
    load();
    return () => {
      current.abort();
      listeners.delete(refresh);
    };
  }, [candidates, enabled, maxAgeMs, mx, retryErrors]);
  const view =
    enabled && result?.mx === mx && result.candidates === candidates
      ? result.view
      : { kind: 'loading' as const };
  return { ...view, retry: () => invalidateAgentOwnershipCache(mx.getUserId() ?? undefined) };
}
