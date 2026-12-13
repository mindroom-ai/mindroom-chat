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
import { agentComputerCapability, listAgentPairedComputers } from './desktopOlmTransport';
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
    failure?: 'reply' | 'unanswered';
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
        failure: reply?.ok ? undefined : reply ? 'reply' : 'unanswered',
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
    rosterFailure: current?.failure,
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
  runMutation,
  onDisconnected,
}: RosterOptions) {
  const dt = useDesktopT();
  const agentUserId = agent?.userId;
  const requestedName = pairedController?.allowed_agent_names[0] ?? agent?.agentName;
  const { computers, canonicalAgentName, rosterFailure, rosterRefreshing, refreshRoster } =
    useAgentPairedComputers(mx, owned ? agentUserId : undefined, requestedName);
  const agentName = canonicalAgentName ?? requestedName;
  const remoteDisabled = rosterFailure !== undefined || rosterRefreshing;
  const capability = agentUserId ? agentComputerCapability(mx, agentUserId) : 'unknown';
  // A timeout alone cannot distinguish a legacy agent from a multi-computer agent that's offline.
  const showRosterError = computers !== null || rosterFailure === 'reply' || capability === 'multi';
  const retry =
    rosterFailure && (showRosterError || capability !== 'legacy')
      ? { onRetry: refreshRoster, pending: rosterRefreshing, error: showRosterError }
      : undefined;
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
    !remoteDisabled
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
    (computers || retry) && agentUserId && agentName
      ? {
          computers,
          localPairingRef,
          disabled: busy,
          remoteDisabled,
          retry,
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
