import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import type { ScopedDesktopAccess } from '../lib/desktopAccessStatus';
import type { DesktopAccessControllerConfig } from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import {
  desktopDisconnectCleanupWarning,
  useDesktopT,
  type RoomMindroomAgent,
} from './desktopAccessHelpers';
import {
  DESKTOP_COMPUTER_MANAGEMENT_TIMEOUT_MS,
  DesktopComputerMutationError,
  disconnectAgentFromThisMac,
  forgetRemoteAgentComputer,
  renameAgentComputerPairing,
} from './desktopComputerManagement';
import { listAgentPairedComputers } from './desktopOlmTransport';
import { matchesDesktopComputer, type DesktopComputersResult } from './desktopPairingProtocol';
import { desktopRosterRevisionsFor } from './desktopRosterRevisions';
import type { PairedComputersSectionProps } from './PairedComputersSection';

/** Null means no roster is available, including on older agents that do not reply. */
const useAgentPairedComputers = (mx: MatrixClient, agentUserId?: string, agentName?: string) => {
  const target = useMemo(() => ({ mx, agentUserId, agentName }), [mx, agentUserId, agentName]);
  const [roster, setRoster] = useState<{
    target: typeof target;
    revision: number;
    reply: Extract<DesktopComputersResult, { ok: true }>;
  }>();
  const relayRevisions = useAtomValue(desktopRosterRevisionsFor(mx));
  const relayRevision = agentUserId ? (relayRevisions.get(agentUserId) ?? 0) : 0;
  const [localRevision, setLocalRevision] = useState(0);
  const revision = localRevision + relayRevision;
  useEffect(() => {
    if (!target.agentUserId || !target.agentName) return undefined;
    const query = new AbortController();
    void listAgentPairedComputers(
      target.mx,
      target.agentUserId,
      target.agentName,
      query.signal,
      DESKTOP_COMPUTER_MANAGEMENT_TIMEOUT_MS
    )
      .then((reply) => {
        if (!query.signal.aborted) {
          setRoster(reply.ok ? { target, revision, reply } : undefined);
        }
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
    refreshRoster: () => setLocalRevision((value) => value + 1),
  };
};

type RosterOptions = {
  mx: MatrixClient;
  agent?: RoomMindroomAgent;
  owned: boolean;
  desktopAvailable: boolean;
  snapshot: ScopedDesktopAccess | null;
  pairedController?: DesktopAccessControllerConfig;
  busy: boolean;
  pairing: boolean;
  justPaired: boolean;
  runMutation: (
    kind: 'roster' | 'disconnect',
    action: () => Promise<void>,
    describeError?: (cause: unknown) => string
  ) => Promise<boolean>;
  onDisconnected: (warning: string | null) => void;
};

export function usePairedComputersRoster({
  mx,
  agent,
  owned,
  desktopAvailable,
  snapshot,
  pairedController,
  busy,
  pairing,
  justPaired,
  runMutation,
  onDisconnected,
}: RosterOptions) {
  const dt = useDesktopT();
  const agentUserId = agent?.userId;
  const requestedName = pairedController?.allowed_agent_names[0] ?? agent?.agentName;
  const { computers, canonicalAgentName, rosterRefreshing, refreshRoster } =
    useAgentPairedComputers(mx, owned ? agentUserId : undefined, requestedName);
  const agentName = canonicalAgentName ?? requestedName;
  const localStatus = desktopAvailable ? snapshot?.status : undefined;
  const localPairing = localStatus?.pairing;
  const hasLocalIdentity = Boolean(localPairing?.user_id && localPairing.device_id);
  const localComputer = computers?.find((computer) =>
    matchesDesktopComputer(computer, localPairing?.user_id, localPairing?.device_id)
  );
  const localPairingRef = localComputer?.pairing_ref;
  // Missing slots during startup or recovery do not mean the local controller is gone.
  const canForget =
    !desktopAvailable ||
    Boolean(
      snapshot?.accountsKnown &&
      localStatus?.config.state !== 'invalid' &&
      (hasLocalIdentity || !pairedController)
    );
  const hasOtherComputer =
    canForget && computers?.some((computer) => computer.pairing_ref !== localPairingRef);
  // The helper publishes the controller before the agent confirms the pairing.
  const pairingMissing = Boolean(
    !pairing &&
    pairedController &&
    hasLocalIdentity &&
    computers &&
    !localComputer &&
    !(justPaired && rosterRefreshing)
  );

  const disconnectLocal = () => {
    if (busy || !agentUserId || !pairedController || !agentName) return Promise.resolve(false);
    return runMutation('disconnect', async () => {
      const outcome = await disconnectAgentFromThisMac(
        mx,
        pairedController.controller_key,
        agentUserId,
        agentName,
        localComputer
      );
      refreshRoster();
      onDisconnected(outcome === 'local-only' ? desktopDisconnectCleanupWarning(dt) : null);
    });
  };

  const mutateRoster = (action: () => Promise<void>) =>
    runMutation(
      'roster',
      async () => {
        await action();
        refreshRoster();
      },
      (cause) => {
        if (cause instanceof DesktopComputerMutationError && cause.code === 'computer_not_found') {
          refreshRoster();
          return dt(
            'featureUi.desktopAccess.computers.changedRetry',
            'The pairing changed. Check the paired computers list and try again.'
          );
        }
        return errorMessage(cause);
      }
    );

  const removeActionFor: PairedComputersSectionProps['removeActionFor'] = (computer) => {
    if (computer.pairing_ref === localPairingRef && pairedController) return 'disconnect';
    return canForget ? 'forget' : undefined;
  };
  const section: PairedComputersSectionProps | undefined =
    computers && agentUserId && agentName
      ? {
          computers,
          localPairingRef,
          disabled: busy,
          remoteDisabled: rosterRefreshing,
          removeActionFor,
          onRename: (computer, label) =>
            busy || rosterRefreshing
              ? Promise.resolve(false)
              : mutateRoster(() =>
                  renameAgentComputerPairing(mx, agentUserId, agentName, computer, label)
                ),
          onRemove: (computer) => {
            const action = removeActionFor(computer);
            if (action === 'disconnect') return disconnectLocal();
            if (action !== 'forget' || busy || rosterRefreshing) return Promise.resolve(false);
            return mutateRoster(() =>
              forgetRemoteAgentComputer(mx, agentUserId, agentName, computer)
            );
          },
        }
      : undefined;
  return {
    section,
    hasOtherComputer,
    pairingMissing,
    refreshRoster,
    onDisconnect: localComputer ? undefined : () => void disconnectLocal(),
  };
}
