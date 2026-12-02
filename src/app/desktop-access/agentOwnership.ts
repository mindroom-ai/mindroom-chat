import { useEffect, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { getClientConfig } from '../config/useClientConfig';
import type { DesktopAccessSnapshot } from '../lib/desktopBridge';
import {
  BrowserProvisioningNetworkError,
  checkLocalMindroomAgents,
  getLocalMindroomConnections,
  LocalMindroomApiError,
} from '../local-mindroom/api';
import {
  notifyLocalMindroomConnectionsChanged,
  onLocalMindroomConnectionsChanged,
  resolveProvisioningRequest,
} from '../local-mindroom/provisioning';
import { getMxIdLocalPart, getMxIdServer } from '../matrix/matrix';
import { AGENT_USERNAME_PREFIX } from '../matrix/protocol/agentIdentity';
import {
  AGENT_NAMESPACE_RE,
  findPairedController,
  isDesktopAgentCandidate,
  type AgentNameBinding,
} from './desktopAccessHelpers';

const PROVISIONED_NAMESPACE_RE = /^(?:[abcdefghjkmnpqrstuvwxyz23456789]{8}|[0-9a-f]{8})$/;
const POLICY_TTL = 5 * 60_000;
// Leave time inside Electron's 10-second GESTURE_WINDOW_MS for beginSetup.
const OWNERSHIP_TIMEOUT_MS = 8_000;
const CHECK_AGENTS_BATCH_SIZE = 64;
const UNOWNED = 'This agent does not belong to your linked Local MindRoom installations.';

type Policy =
  | { kind: 'enforced'; namespaces: Map<string, string>; hasExemptConnection: boolean }
  | { kind: 'unmanaged'; unverifiedCrossOriginBrowser?: true };

type OwnedAgent = {
  owned: true;
  source: 'namespace' | 'exempt' | 'unmanaged';
  matchedNamespace?: string;
  installName?: string;
  unverifiedCrossOriginBrowser?: true;
};

export const ownedAgentNameBinding = (ownership: OwnedAgent): AgentNameBinding => ({
  expectedNamespace: ownership.source === 'namespace' ? ownership.matchedNamespace : undefined,
  allowAnyNamespaceSuffix: ownership.source === 'unmanaged',
});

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
  // An official-app override must not bypass ownership on a custom homeserver.
  const authenticatedProvisioning = canAuthenticate ? provisioningBaseUrl : undefined;
  const provisioning = authenticatedProvisioning ?? sessionOrigin;
  const required = hosted || Boolean(override && authenticatedProvisioning);
  const key = `${userId}\0${sessionOrigin}\0${provisioning}\0${required}`;
  let tokenRequest: Promise<string> | undefined;
  const openId = async (signal: AbortSignal): Promise<string> => {
    signal.throwIfAborted();
    // Use the client's own authenticated transport, including Cloudflare Access when configured.
    const token = await (tokenRequest ??= mintOpenId(mx));
    signal.throwIfAborted();
    return token;
  };
  return { key, userId, provisioning, required, openId };
};
type Context = ReturnType<typeof requestContext>;

const mintOpenId = async (mx: MatrixClient): Promise<string> => {
  const { access_token: token } = await mx.getOpenIdToken();
  if (typeof token !== 'string' || !token) throw new Error('Homeserver returned no OpenID token.');
  return token;
};

const hasStatus = (cause: unknown, signal: AbortSignal, ...statuses: number[]) =>
  !signal.aborted && cause instanceof LocalMindroomApiError && statuses.includes(cause.status);

// Race the deadline too: the SDK token request and native HTTP do not take an AbortSignal.
const withDeadline = async <T>(work: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal) => {
  caller?.throwIfAborted();
  const controller = new AbortController();
  const { signal } = controller;
  const onCallerAbort = () => controller.abort(caller?.reason);
  caller?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error('Agent ownership check timed out.')),
    OWNERSHIP_TIMEOUT_MS
  );
  let onAbort = () => {};
  try {
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () =>
        reject(
          signal.reason instanceof Error ? signal.reason : new Error('Ownership check cancelled.')
        );
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([work(signal), cancelled]);
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', onCallerAbort);
    signal.removeEventListener('abort', onAbort);
  }
};

const loadPolicy = async (context: Context, signal: AbortSignal): Promise<Policy> => {
  const token = await context.openId(signal);
  let response;
  try {
    response = await getLocalMindroomConnections(token, context.provisioning, undefined, signal);
  } catch (cause) {
    if (!context.required && !signal.aborted) {
      if (cause instanceof BrowserProvisioningNetworkError)
        return { kind: 'unmanaged', unverifiedCrossOriginBrowser: true };
      if (hasStatus(cause, signal, 404, 405)) return { kind: 'unmanaged' };
    }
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
    if (!AGENT_NAMESPACE_RE.test(ns)) throw new Error('Invalid Local MindRoom namespace.');
    namespaces.set(ns, typeof name === 'string' ? name.trim() : '');
  }
  return { kind: 'enforced', namespaces, hasExemptConnection };
};

type CacheEntry = {
  pending: Promise<Policy>;
  at?: number;
};
const cache = new Map<string, CacheEntry>();

const invalidateAgentOwnershipCache = (userId?: string): void => {
  if (userId === undefined) cache.clear();
  else for (const key of cache.keys()) if (key.startsWith(`${userId}\0`)) cache.delete(key);
};
export const clearAgentOwnershipCache = (): void => cache.clear();
onLocalMindroomConnectionsChanged(invalidateAgentOwnershipCache);

const readPolicy = (context: Context, maxAgeMs = POLICY_TTL): Promise<Policy> => {
  const cached = cache.get(context.key);
  if (
    cached &&
    (cached.at === undefined || Date.now() - cached.at < Math.min(maxAgeMs, POLICY_TTL))
  )
    return cached.pending;

  const entry: CacheEntry = {
    pending: withDeadline((signal) => loadPolicy(context, signal)),
  };
  cache.set(context.key, entry);
  void entry.pending.then(
    () => {
      entry.at = Date.now();
    },
    () => {
      if (cache.get(context.key) === entry) cache.delete(context.key);
    }
  );
  return entry.pending;
};

const resolveCandidateOwnership = async (
  context: Context,
  policy: Policy,
  userIds: readonly string[],
  signal: AbortSignal
): Promise<ReadonlyMap<string, OwnedAgent>> => {
  signal.throwIfAborted();
  const owned = new Map<string, OwnedAgent>();
  const exempt = { owned: true, source: 'exempt' } as const;
  const exemptCandidates: { userId: string; localpart: string; suffix: string }[] = [];
  for (const userId of userIds) {
    const localpart = getMxIdLocalPart(userId)?.toLowerCase();
    if (!localpart || !isDesktopAgentCandidate(userId, context.userId)) continue;
    if (policy.kind === 'unmanaged') {
      owned.set(userId, {
        owned: true,
        source: 'unmanaged',
        unverifiedCrossOriginBrowser: policy.unverifiedCrossOriginBrowser,
      });
      continue;
    }
    const rest = localpart.slice(AGENT_USERNAME_PREFIX.length);
    const separator = rest.lastIndexOf('_');
    const tail = rest.slice(separator + 1);
    const installName = separator > 0 ? policy.namespaces.get(tail) : undefined;
    if (installName !== undefined) {
      owned.set(userId, {
        owned: true,
        source: 'namespace',
        matchedNamespace: tail,
        installName: installName || undefined,
      });
    } else if (policy.hasExemptConnection) {
      exemptCandidates.push({ userId, localpart, suffix: separator >= 0 ? tail : '' });
    }
  }

  if (exemptCandidates.length === 0) return owned;
  // Reuse the listing's token on a fresh read; a cached policy never stores tokens.
  const token = await context.openId(signal);
  for (let i = 0; i < exemptCandidates.length; i += CHECK_AGENTS_BATCH_SIZE) {
    const batch = exemptCandidates.slice(i, i + CHECK_AGENTS_BATCH_SIZE);
    try {
      const res = await checkLocalMindroomAgents(
        batch.map(({ localpart }) => localpart),
        token,
        context.provisioning,
        undefined,
        signal
      );
      if (!Array.isArray(res?.owned_usernames))
        throw new Error('Invalid Local MindRoom agent check.');
      const usernames = new Set(
        res.owned_usernames.filter((u) => typeof u === 'string').map((u) => u.toLowerCase())
      );
      for (const { userId, localpart } of batch)
        if (usernames.has(localpart)) owned.set(userId, exempt);
    } catch (cause) {
      if (!hasStatus(cause, signal, 404)) throw cause;
      for (const { userId, suffix } of batch)
        if (!PROVISIONED_NAMESPACE_RE.test(suffix)) owned.set(userId, exempt);
    }
  }
  return owned;
};

export const requireOwnedAgent = async (
  mx: MatrixClient,
  agentUserId: string,
  { forceRefresh, signal: caller }: { forceRefresh?: boolean; signal?: AbortSignal } = {}
): Promise<OwnedAgent> => {
  const context = requestContext(mx);
  if (!isDesktopAgentCandidate(agentUserId, context.userId)) throw new Error(UNOWNED);
  return withDeadline(async (signal) => {
    const policy = forceRefresh ? await loadPolicy(context, signal) : await readPolicy(context);
    const owned = await resolveCandidateOwnership(context, policy, [agentUserId], signal);
    const result = owned.get(agentUserId);
    if (!result) throw new Error(UNOWNED);
    return result;
  }, caller);
};

type Candidate = { userId: string };
export const accessibleAgents = <T extends Candidate>(
  candidates: readonly T[],
  owned: ReadonlyMap<string, OwnedAgent> | undefined,
  snapshot: DesktopAccessSnapshot | null,
  requesterId?: string
): T[] =>
  candidates.filter(
    ({ userId }) => owned?.has(userId) || findPairedController(snapshot, userId, requesterId)
  );

type OwnershipView =
  | { kind: 'loading' | 'error'; owned?: undefined }
  | { kind: 'ready'; owned: ReadonlyMap<string, OwnedAgent> };

export function useAgentOwnership(
  mx: MatrixClient,
  candidates: readonly Candidate[],
  { enabled = true, maxAgeMs = POLICY_TTL }: { enabled?: boolean; maxAgeMs?: number } = {}
): OwnershipView & { retry: () => void } {
  const candidateKey = [...new Set(candidates.map(({ userId }) => userId))].sort().join('\0');
  const [result, setResult] = useState<{
    mx: MatrixClient;
    candidateKey: string;
    view: OwnershipView;
  }>();
  useEffect(() => {
    if (!enabled || !candidateKey) return undefined;
    let current: AbortController;
    const load = () => {
      current?.abort();
      const controller = new AbortController();
      current = controller;
      const publish = (view: OwnershipView) => {
        if (!controller.signal.aborted) setResult({ mx, candidateKey, view });
      };
      publish({ kind: 'loading' });
      void withDeadline(async (signal) => {
        const context = requestContext(mx);
        const eligible = candidateKey
          .split('\0')
          .filter((userId) => isDesktopAgentCandidate(userId, context.userId));
        if (eligible.length === 0) return new Map<string, OwnedAgent>();
        const policy = await readPolicy(context, maxAgeMs);
        return resolveCandidateOwnership(context, policy, eligible, signal);
      }, controller.signal).then(
        (owned) => publish({ kind: 'ready', owned }),
        () => publish({ kind: 'error' })
      );
    };
    const refresh = (userId?: string) => {
      if (userId === undefined || userId === mx.getUserId()) load();
    };
    const unsubscribe = onLocalMindroomConnectionsChanged(refresh);
    load();
    return () => {
      current.abort();
      unsubscribe();
    };
  }, [candidateKey, enabled, maxAgeMs, mx]);
  const view =
    enabled && result?.mx === mx && result.candidateKey === candidateKey
      ? result.view
      : { kind: 'loading' as const };
  return {
    ...view,
    retry: () => notifyLocalMindroomConnectionsChanged(mx.getUserId() ?? undefined),
  };
}
