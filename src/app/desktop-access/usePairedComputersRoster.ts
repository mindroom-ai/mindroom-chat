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

/** Only a successful reply can replace the last known roster for this target. */
const useAgentPairedComputers = (mx: MatrixClient, agentUserId?: string, agentName?: string) => {
  const target = useMemo(() => ({ mx, agentUserId, agentName }), [mx, agentUserId, agentName]);
  const [roster, setRoster] = useState<{
    target: typeof target;
    revision: number;
    lastSuccess?: Extract<DesktopComputersResult, { ok: true }>;
    failed: boolean;
  }>();
  const relayRevisions = useAtomValue(desktopRosterRevisionsFor(mx));
  const relayRevision = agentUserId ? (relayRevisions.get(agentUserId) ?? 0) : 0;
  const [localRevision, setLocalRevision] = useState(0);
  const revision = localRevision + relayRevision;
  useEffect(() => {
    if (!target.agentUserId || !target.agentName) return undefined;
    const query = new AbortController();
    const settle = (reply?: DesktopComputersResult) => {
      if (query.signal.aborted) return;
      setRoster((previous) => ({
        target,
        revision,
        lastSuccess: reply?.ok
          ? reply
          : previous?.target === target
            ? previous.lastSuccess
            : undefined,
        failed: !reply?.ok,
      }));
    };
    void listAgentPairedComputers(
      target.mx,
      target.agentUserId,
      target.agentName,
      query.signal,
      DESKTOP_COMPUTER_MANAGEMENT_TIMEOUT_MS
    ).then(settle, () => settle());
    return () => query.abort();
  }, [target, revision]);
  const current = roster?.target === target ? roster : undefined;
  return {
    computers: current?.lastSuccess?.computers ?? null,
    canonicalAgentName: current?.lastSuccess?.agent_name,
    rosterFailed: current?.failed === true,
    rosterRefreshing: current?.revision !== revision,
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
  const { computers, canonicalAgentName, rosterFailed, rosterRefreshing, refreshRoster } =
    useAgentPairedComputers(mx, owned ? agentUserId : undefined, requestedName);
  const agentName = canonicalAgentName ?? requestedName;
  const remoteDisabled = rosterFailed || rosterRefreshing;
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
    !(justPaired && remoteDisabled)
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
    (computers || rosterFailed) && agentUserId && agentName
      ? {
          computers,
          localPairingRef,
          disabled: busy,
          remoteDisabled,
          retry: rosterFailed ? { onRetry: refreshRoster, pending: rosterRefreshing } : undefined,
          removeActionFor,
          onRename: (computer, label) =>
            busy || remoteDisabled
              ? Promise.resolve(false)
              : mutateRoster(() =>
                  renameAgentComputerPairing(mx, agentUserId, agentName, computer, label)
                ),
          onRemove: (computer) => {
            const action = removeActionFor(computer);
            if (action === 'disconnect') return disconnectLocal();
            if (action !== 'forget' || busy || remoteDisabled) return Promise.resolve(false);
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
    onDisconnect: pairedController && !localComputer ? () => void disconnectLocal() : undefined,
  };
}
