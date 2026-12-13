import type { MatrixClient } from 'matrix-js-sdk';
import { selectAccountSnapshot } from '../lib/desktopAccessStatus';
import {
  cachedDesktopAccessSnapshot,
  requireDesktopAccess,
  requireDesktopAccountKey,
  unwrapDesktopResult,
} from './desktopAccessController';
import {
  agentSupportsMultipleComputers,
  disconnectAgentComputer,
  disconnectAgentPairing,
  listAgentPairedComputers,
  renameAgentComputer,
} from './desktopOlmTransport';
import {
  matchesDesktopComputer,
  type DesktopComputerTarget,
  type DesktopPairedComputer,
} from './desktopPairingProtocol';

/** How long to wait for an agent that may be offline. */
export const DESKTOP_COMPUTER_MANAGEMENT_TIMEOUT_MS = 8000;
const ROSTER_PROBE_TIMEOUT_MS = 3000;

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
    cachedDesktopAccessSnapshot() ??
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
  return disconnectAgentPairing(
    mx,
    agentUserId,
    agentName,
    undefined,
    DESKTOP_COMPUTER_MANAGEMENT_TIMEOUT_MS
  ).then(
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
    DESKTOP_COMPUTER_MANAGEMENT_TIMEOUT_MS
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
