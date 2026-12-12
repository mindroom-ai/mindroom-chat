import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { AuthenticationCancelled } from '../account/uia/useAuthenticatedAction';
import type { UiaRunner } from '../account/watch/connectWatch';
import {
  desktopAccountKey,
  normalizeHomeserverUrl,
  tryDesktopAccountKey,
} from '../lib/desktopAccountKey';
import {
  desktopComputerLabel,
  scopeDesktopAccessSnapshot,
  selectAccountSnapshot,
} from '../lib/desktopAccessStatus';
import type {
  DesktopAccessBridge,
  DesktopAccessFinishSetupRequest,
  DesktopAccessMode,
  DesktopAccessOpenExtensionDirResult,
  DesktopAccessPairResult,
  DesktopAccessSetBrowserConfigRequest,
  DesktopAccessSnapshot,
  DesktopAccessUpdateLimitsRequest,
  DesktopBridge,
  DesktopResult,
} from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { desktopBridge } from '../lib/nativeShell';
import { ownedAgentNameBinding, requireOwnedAgent } from './agentOwnership';
import {
  agentSupportsMultipleComputers,
  confirmAgentPairing,
  disconnectAgentComputer,
  disconnectAgentPairing,
  listAgentPairedComputers,
  renameAgentComputer,
  requestAgentSetupOffer,
} from './desktopOlmTransport';
import {
  desktopPairingMetadata,
  matchesDesktopComputer,
  sameHomeserver,
  type DesktopComputerTarget,
  type DesktopComputersResult,
  type DesktopPairedComputer,
  type DesktopPairInvite,
} from './desktopPairingProtocol';
import { mintDesktopLoginToken } from './mintDesktopLoginToken';

const ACCESSIBILITY_POLL_MS = 1000;
/** How long to wait for an agent that may be offline. */
const MANAGEMENT_TIMEOUT_MS = 8000;
const ROSTER_PROBE_TIMEOUT_MS = 3000;

export type DesktopPairingStep =
  'requesting_offer' | 'signing_in' | 'pairing' | 'confirming' | 'finishing';

/** What Choose limits sets for a restricted agent. */
export type DesktopAccessLimits = Omit<
  DesktopAccessFinishSetupRequest,
  'controllerKey' | 'agentName' | 'mode'
>;

export type PairAgentParams = {
  agentUserId: string;
  agentName: string;
  mode: DesktopAccessMode;
  limits?: DesktopAccessLimits;
};

/** Where the helper signs in and what it claims: an eligible setup offer, or a relayed invite. */
type HelperPairingTarget = Pick<
  DesktopPairInvite,
  'controller' | 'agent_name' | 'homeserver' | 'user_id' | 'code' | 'cloudflare_access'
>;

/** The Mac Computer Access bridge of the desktop app; throws in a browser. */
export const requireDesktopAccess = (): DesktopAccessBridge => {
  const bridge = desktopBridge()?.desktopAccess;
  if (!bridge) throw new Error('Mac Computer Access needs the MindRoom Chat app for Mac.');
  return bridge;
};

/** The value of a bridge call, or its failure as an error. */
export const unwrapDesktopResult = <T>(result: DesktopResult<T>): T => {
  if (result.ok) return result.value;
  throw new Error(result.message ?? result.code);
};

const createSnapshotStore = (bridge?: DesktopBridge) => {
  const access = bridge?.desktopAccess;
  const listeners = new Set<() => void>();
  let state = {
    deviceSnapshot: null as DesktopAccessSnapshot | null,
    error: null as string | null,
    loading: Boolean(access),
  };
  let subscribed = false;
  let reading: 'passive' | 'reconnect' | undefined;
  let reconnectQueued = false;
  const update = (next: typeof state) => {
    if (!access) return;
    state = next;
    listeners.forEach((listener) => listener());
  };
  const applySnapshot = (deviceSnapshot: DesktopAccessSnapshot) =>
    update({ deviceSnapshot, error: null, loading: false });
  const setError = (error: string | null) => update({ ...state, error, loading: false });
  const refresh = async (...args: Parameters<DesktopAccessBridge['status']>): Promise<void> => {
    if (!access) return;
    if (reading) {
      if (reading === 'passive' && args[0] === 'reconnect') reconnectQueued = true;
      return;
    }
    reading = args[0] ?? 'passive';
    const before = state;
    try {
      const next = unwrapDesktopResult(await access.status(...args));
      // A snapshot that arrived during the read takes precedence over its reply.
      if (state === before) applySnapshot(next);
    } catch (cause) {
      if (state === before) setError(errorMessage(cause));
    } finally {
      reading = undefined;
      if (reconnectQueued) {
        reconnectQueued = false;
        void refresh('reconnect');
      }
    }
  };
  const subscribe = (probePermissions: boolean) => (listener: () => void) => {
    listeners.add(listener);
    // Keep the per-window cache current even between mounts. A new preload gets its own store.
    if (access && !subscribed) {
      subscribed = true;
      bridge?.onShellEvent((event) => {
        if (event.type === 'desktop-access-status') applySnapshot(event.snapshot);
      });
    }
    const snapshot = state.deviceSnapshot;
    // macOS permissions can change in either direction while the view is closed.
    if (probePermissions) void refresh('reconnect');
    else if (!snapshot || (!snapshot.helperRunning && snapshot.helperError)) void refresh();
    return () => {
      listeners.delete(listener);
    };
  };
  return {
    subscribe: subscribe(false),
    subscribeWithPermissionProbe: subscribe(true),
    getSnapshot: () => state,
    refresh,
  };
};

const snapshotStores = new WeakMap<DesktopBridge, ReturnType<typeof createSnapshotStore>>();
const inactiveStore = createSnapshotStore();

const getSnapshotStore = (bridge?: DesktopBridge) => {
  if (!bridge) return inactiveStore;
  let store = snapshotStores.get(bridge);
  if (!store) {
    store = createSnapshotStore(bridge);
    snapshotStores.set(bridge, store);
  }
  return store;
};

/** Shared live state, with optional permission probes for the views that display them. */
export const useDesktopAccessSnapshot = ({
  accountKey,
  pollAccessibility = false,
  enabled = true,
}: {
  accountKey: string | null;
  pollAccessibility?: boolean;
  enabled?: boolean;
}) => {
  const bridge = desktopBridge();
  const { subscribe, subscribeWithPermissionProbe, getSnapshot, refresh } = getSnapshotStore(
    enabled && bridge?.desktopAccess ? bridge : undefined
  );
  const { deviceSnapshot, error, loading } = useSyncExternalStore(
    pollAccessibility ? subscribeWithPermissionProbe : subscribe,
    getSnapshot
  );

  const needsAccessibility =
    pollAccessibility &&
    deviceSnapshot !== null &&
    deviceSnapshot.permissions.accessibility !== 'granted';
  const needsScreenRecording =
    pollAccessibility &&
    deviceSnapshot !== null &&
    deviceSnapshot.permissions.screen_recording !== 'granted';
  useEffect(() => {
    if (!needsAccessibility && !needsScreenRecording) return undefined;
    const probe = () => void refresh();
    const timer = needsAccessibility ? setInterval(probe, ACCESSIBILITY_POLL_MS) : undefined;
    window.addEventListener('focus', probe);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', probe);
    };
  }, [needsAccessibility, needsScreenRecording, refresh]);

  const snapshot = useMemo(
    () =>
      deviceSnapshot && accountKey ? scopeDesktopAccessSnapshot(deviceSnapshot, accountKey) : null,
    [accountKey, deviceSnapshot]
  );
  return { snapshot, deviceSnapshot, loading, error };
};

/** Null means no roster is available, including on older agents that do not reply. */
export const useAgentPairedComputers = (
  mx: MatrixClient,
  agentUserId?: string,
  agentName?: string
) => {
  const target = useMemo(() => ({ mx, agentUserId, agentName }), [mx, agentUserId, agentName]);
  const [roster, setRoster] = useState<{
    target: typeof target;
    revision: number;
    reply: Extract<DesktopComputersResult, { ok: true }>;
  }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!target.agentUserId || !target.agentName) return undefined;
    const query = new AbortController();
    void listAgentPairedComputers(
      target.mx,
      target.agentUserId,
      target.agentName,
      query.signal,
      MANAGEMENT_TIMEOUT_MS
    )
      .then((reply) => {
        if (!query.signal.aborted) setRoster(reply.ok ? { target, revision, reply } : undefined);
      })
      .catch(() => {
        if (!query.signal.aborted) setRoster(undefined);
      });
    return () => query.abort();
  }, [target, revision]);
  const current = roster?.target === target ? roster : undefined;
  return {
    computers: current?.reply.computers ?? null,
    canonicalAgentName: current?.reply.agent_name,
    rosterRefreshing: current !== undefined && current.revision !== revision,
    refreshRoster: () => setRevision((value) => value + 1),
  };
};

/** The canonical slot key for the signed-in Matrix session, never for an offer or controller. */
export const activeDesktopAccountKey = (mx: MatrixClient): string | null =>
  tryDesktopAccountKey(mx.getHomeserverUrl(), mx.getUserId());

export const requireDesktopAccountKey = (mx: MatrixClient): string =>
  desktopAccountKey(mx.getHomeserverUrl(), mx.getUserId() ?? '');

/**
 * Refuses a setup offer or relayed invite that names another homeserver or account than this
 * session's. The offer and the helper sign-in must agree on where the pairing belongs.
 */
export const requireOwnAccount = (mx: MatrixClient, homeserver: string, userId: string): void => {
  if (!sameHomeserver(homeserver, mx.getHomeserverUrl()))
    throw new Error('This pairing offer names another homeserver than the one you signed in to.');
  if (!tryDesktopAccountKey(homeserver, userId) || userId !== mx.getUserId())
    throw new Error('This pairing offer is for another account.');
};

/**
 * Opens the setup authorization after the bounded ownership check and before contacting the
 * agent. The agent may take longer to answer than the click authorization lasts.
 */
export const beginHelperSetup = async (accountKey: string): Promise<void> =>
  unwrapDesktopResult(await requireDesktopAccess().beginSetup(accountKey));

export const localComputerMetadata = (snapshot: DesktopAccessSnapshot) =>
  desktopPairingMetadata({
    label: desktopComputerLabel(snapshot),
    hostname: snapshot.hostname,
    platform: snapshot.platform,
  });

/**
 * Signs the helper in as this account unless it already is: silently with a one-time login token
 * where the homeserver mints one, else through the helper's browser sign-in.
 */
const ensureHelperSession = async (
  mx: MatrixClient,
  access: DesktopAccessBridge,
  accountKey: string,
  target: HelperPairingTarget,
  runUia: UiaRunner,
  onSignIn: () => void
): Promise<void> => {
  const snapshot = unwrapDesktopResult(await access.status('reconnect'));
  const session = selectAccountSnapshot(snapshot, accountKey)?.status.pairing;
  const { user_id: userId, cloudflare_access: cloudflareAccess } = target;
  const homeserver = normalizeHomeserverUrl(mx.getHomeserverUrl());
  const signedIn =
    session?.session_state === 'ready' &&
    session.user_id === userId &&
    session.homeserver !== null &&
    sameHomeserver(session.homeserver, homeserver);
  if (signedIn) return;
  onSignIn();
  const minted = await mintDesktopLoginToken(mx, runUia, {
    homeserverUrl: homeserver,
    cloudflareAccess,
  });
  if (minted.kind === 'cancelled') throw new AuthenticationCancelled();
  if (minted.kind === 'failed') throw new Error(minted.reason);
  unwrapDesktopResult(
    await access.login(
      {
        homeserver,
        userId,
        method: 'sso',
        ...(minted.kind === 'token' ? { loginToken: minted.loginToken } : {}),
        cloudflareAccess,
        // The helper refuses to sign in over a saved session, even an unreadable one.
        replace: session !== undefined && session.session_state !== 'missing',
      },
      accountKey
    )
  );
};

/**
 * Signs the helper in if needed and has it claim the pairing code from the controller. The agent
 * may ask only on behalf of this account, so a pairing never serves another user.
 */
export const pairHelperWithController = async (
  mx: MatrixClient,
  target: HelperPairingTarget,
  runUia: UiaRunner,
  accountKey: string,
  onStep?: (step: 'signing_in' | 'pairing') => void
): Promise<DesktopAccessPairResult> => {
  const { controller, user_id: userId } = target;
  requireOwnAccount(mx, target.homeserver, userId);
  const access = requireDesktopAccess();
  if (accountKey !== requireDesktopAccountKey(mx))
    throw new Error('The active Matrix account changed during pairing.');
  await ensureHelperSession(mx, access, accountKey, target, runUia, () => onStep?.('signing_in'));
  onStep?.('pairing');
  return unwrapDesktopResult(
    await access.pair(
      {
        controller: {
          userId: controller.user_id,
          deviceId: controller.device_id,
          ed25519: controller.ed25519,
        },
        allowedRequesterIds: [userId],
        allowedAgentNames: [target.agent_name],
        code: target.code,
        cloudflareAccess: target.cloudflare_access,
      },
      accountKey
    )
  );
};

/** Roll back the pairing if confirmation or applying the user's consent fails. */
export const completeHelperPairing = async (
  controllerKey: string,
  { agentName, mode, limits }: Pick<PairAgentParams, 'agentName' | 'mode' | 'limits'>,
  accountKey: string,
  confirm: () => Promise<void>,
  onStep?: (step: DesktopPairingStep) => void
): Promise<DesktopAccessSnapshot> => {
  let mainHandledFailure = false;
  try {
    onStep?.('confirming');
    await confirm();
    onStep?.('finishing');
    const result = await requireDesktopAccess().finishSetup(
      { controllerKey, agentName, mode, ...limits },
      accountKey
    );
    mainHandledFailure =
      !result.ok &&
      (result.code === 'SETUP_ROLLED_BACK' || result.code === 'SETUP_CLEANUP_INCOMPLETE');
    return unwrapDesktopResult(result);
  } catch (error) {
    if (mainHandledFailure) throw error;
    try {
      unwrapDesktopResult(await requireDesktopAccess().abortSetup(controllerKey, accountKey));
    } catch (cleanupError) {
      throw new Error(
        `${errorMessage(error)} Setup cleanup was incomplete: ${errorMessage(cleanupError)}`,
        { cause: cleanupError }
      );
    }
    throw error;
  }
};

/**
 * Gives one agent access to this Mac after the user's consent click: opens the setup authorization,
 * asks the agent for a setup offer over Olm, signs the helper in, has it claim the offer's code,
 * confirms the claimed helper device to the agent, and applies the consented mode. A second agent
 * pairs while the bridge runs.
 */
export const pairAgentOnThisMac = async (
  mx: MatrixClient,
  { agentUserId, agentName, mode, limits }: PairAgentParams,
  runUia: UiaRunner,
  onStep?: (step: DesktopPairingStep) => void,
  signal?: AbortSignal
): Promise<DesktopAccessSnapshot> => {
  const accountKey = requireDesktopAccountKey(mx);
  const ownership = await requireOwnedAgent(mx, agentUserId, { forceRefresh: true, signal });
  signal?.throwIfAborted();
  await beginHelperSetup(accountKey);
  onStep?.('requesting_offer');
  const { offer, controller } = await requestAgentSetupOffer(
    mx,
    agentUserId,
    agentName,
    ownedAgentNameBinding(ownership),
    signal
  );
  if (!offer.eligible) throw new Error(offer.error);
  const paired = await pairHelperWithController(
    mx,
    { ...offer, controller },
    runUia,
    accountKey,
    onStep
  );
  return completeHelperPairing(
    paired.controllerKey,
    { agentName: offer.agent_name, mode, limits },
    accountKey,
    async () => {
      const { verification, deviceId, deviceEd25519 } = paired;
      const confirmed = await confirmAgentPairing(
        mx,
        controller,
        {
          agentName: offer.agent_name,
          token: offer.code,
          verification,
          deviceId,
          deviceEd25519,
          multiComputer: offer.multi_computer === true,
          ...localComputerMetadata(paired.snapshot),
        },
        signal
      );
      if (!confirmed.ok) throw new Error(confirmed.error);
      signal?.throwIfAborted();
    },
    onStep
  );
};

/**
 * Takes an agent's access to this Mac away. The helper drops the controller first, which is what
 * ends the access. Report local-only when removal from the agent's list could not be confirmed.
 */
export const disconnectAgentFromThisMac = async (
  mx: MatrixClient,
  controllerKey: string,
  agentUserId: string,
  agentName: string,
  knownTarget?: DesktopPairedComputer
): Promise<'disconnected' | 'local-only'> => {
  const access = requireDesktopAccess();
  const accountKey = requireDesktopAccountKey(mx);
  const before =
    getSnapshotStore(desktopBridge()).getSnapshot().deviceSnapshot ??
    (await access
      .status()
      .then(unwrapDesktopResult)
      .catch(() => null));
  const localPairing = selectAccountSnapshot(before, accountKey)?.status.pairing;
  const hasIdentity = Boolean(localPairing?.user_id && localPairing.device_id);
  const isLocal = (computer: DesktopPairedComputer) =>
    matchesDesktopComputer(computer, localPairing?.user_id, localPairing?.device_id);
  let target = knownTarget && isLocal(knownTarget) ? knownTarget : undefined;
  unwrapDesktopResult(await access.removeController(controllerKey, accountKey));

  const roster =
    !target && (hasIdentity || !agentSupportsMultipleComputers(mx, agentUserId))
      ? await listAgentPairedComputers(
          mx,
          agentUserId,
          agentName,
          undefined,
          ROSTER_PROBE_TIMEOUT_MS
        ).catch(() => null)
      : null;
  if (roster?.ok) target = roster.computers.find(isLocal);
  if (target) {
    return forgetRemoteAgentComputer(mx, agentUserId, roster?.agent_name ?? agentName, target).then(
      () => 'disconnected',
      () => 'local-only'
    );
  }
  if (roster?.ok && (hasIdentity || roster.computers.length === 0)) return 'disconnected';
  // A valid error response also proves the agent knows the roster protocol.
  if (roster || knownTarget || agentSupportsMultipleComputers(mx, agentUserId)) return 'local-only';
  return disconnectAgentPairing(mx, agentUserId, agentName, undefined, MANAGEMENT_TIMEOUT_MS).then(
    (reply) => (reply.ok ? 'disconnected' : 'local-only'),
    () => 'local-only'
  );
};

/** Keeps the agent's failure code available to roster actions. */
export class DesktopComputerMutationError extends Error {
  constructor(
    message: string,
    readonly code?: string
  ) {
    super(message);
    this.name = 'DesktopComputerMutationError';
  }
}

/** Forgets exactly one remote pairing without changing the local helper. */
export const forgetRemoteAgentComputer = async (
  mx: MatrixClient,
  agentUserId: string,
  agentName: string,
  target: DesktopComputerTarget
): Promise<void> => {
  const result = await disconnectAgentComputer(
    mx,
    agentUserId,
    agentName,
    target,
    undefined,
    MANAGEMENT_TIMEOUT_MS
  );
  if (!result.ok) throw new DesktopComputerMutationError(result.error, result.code);
};

export const renameAgentComputerPairing = async (
  mx: MatrixClient,
  agentUserId: string,
  agentName: string,
  target: DesktopComputerTarget,
  label: string | null
): Promise<void> => {
  const result = await renameAgentComputer(mx, agentUserId, agentName, target, label);
  if (!result.ok) throw new DesktopComputerMutationError(result.error, result.code);
};

/** Updates the consent and limits of a controller in the active account's slot. */
export const updateDesktopAccessLimits = (
  request: DesktopAccessUpdateLimitsRequest,
  accountKey: string
): Promise<DesktopResult<DesktopAccessSnapshot>> =>
  requireDesktopAccess().updateLimits(request, accountKey);

/** Updates desktop browser automation configuration on the local helper. */
export const setDesktopBrowserConfig = async (
  request: DesktopAccessSetBrowserConfigRequest,
  accountKey: string
): Promise<DesktopAccessSnapshot> =>
  unwrapDesktopResult(await requireDesktopAccess().setBrowserConfig(request, accountKey));

/** Connects the configured desktop browser integration on the local helper. */
export const connectDesktopBrowser = async (accountKey: string): Promise<DesktopAccessSnapshot> =>
  unwrapDesktopResult(await requireDesktopAccess().browserConnect(accountKey));

/** Disconnects the active desktop browser integration on the local helper. */
export const disconnectDesktopBrowser = async (
  accountKey: string
): Promise<DesktopAccessSnapshot> =>
  unwrapDesktopResult(await requireDesktopAccess().browserDisconnect(accountKey));

/** Refreshes the installed browser extension files and opens the extension folder. */
export const openBrowserExtensionDir = async (): Promise<DesktopAccessOpenExtensionDirResult> =>
  unwrapDesktopResult(await requireDesktopAccess().openBrowserExtensionDir());
