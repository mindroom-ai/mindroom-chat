import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { AuthenticationCancelled } from '../account/uia/useAuthenticatedAction';
import type { UiaRunner } from '../account/watch/connectWatch';
import { errorMessage } from '../lib/errorMessage';
import { isDesktopAccessAvailable } from '../lib/nativeShell';
import { settingsModalAtom } from '../navigation/settingsModal';
import { SettingsPages } from '../navigation/settingsPages';
import {
  accessibleAgents,
  requireOwnedPairedController,
  useAgentOwnership,
} from './agentOwnership';
import { BrowserPairSection } from './BrowserPairSection';
import { ChooseLimitsForm, type ChooseLimitsResult } from './ChooseLimitsForm';
import {
  activeDesktopAccountKey,
  pairAgentOnThisMac,
  requireDesktopAccess,
  updateDesktopAccessLimits,
  unwrapDesktopResult,
  useDesktopAccessSnapshot,
  type DesktopPairingStep,
} from './desktopAccessController';
import {
  controllerNeedsReconnectForFullAccess,
  findPairedController,
  isControllerFullAccess,
  resolveRoomAgents,
  useDesktopT,
  type RoomAgentMember,
  type RoomMindroomAgent,
} from './desktopAccessHelpers';
import { DesktopAccessModalHeader, MacAccessIdentity } from './DesktopAccessModalHeader';
import {
  desktopAccessProgressText,
  DesktopAccessAgentPicker,
  DesktopAccessBlocked,
  DesktopAccessConsent,
  DesktopAccessManage,
  type DesktopAccessBusyAction,
} from './DesktopAccessModalViews';
import { PairedComputersSection } from './PairedComputersSection';
import { usePairedComputersRoster } from './usePairedComputersRoster';

let browserSettingsRequestSeq = 0;

export type DesktopAccessModalContentProps = {
  mx: MatrixClient;
  agent?: RoomMindroomAgent;
  members?: readonly RoomAgentMember[];
  resumeControllerKey?: string;
  runUia: UiaRunner;
  onClose: () => void;
  onLimitsOpenChange?: (open: boolean) => void;
};

/** 2-click Mac Computer Access consent sheet, multi-agent picker, limits editor, and browser relay. */
export function DesktopAccessModalContent({
  mx,
  agent,
  members = [],
  resumeControllerKey,
  runUia,
  onClose,
  onLimitsOpenChange,
}: DesktopAccessModalContentProps) {
  const dt = useDesktopT();
  // The dialog keeps this label reference when its heading moves into the Manage scroll area.
  const titleId = useId();
  // The Close button remounts when the header moves. Only restore focus if it was on Close.
  const restoreCloseFocus = useRef(false);
  const closeRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    if (restoreCloseFocus.current) {
      restoreCloseFocus.current = false;
      button.focus({ preventScroll: true });
    }
    return () => {
      restoreCloseFocus.current = button.ownerDocument.activeElement === button;
    };
  }, []);
  const setSettingsModal = useSetAtom(settingsModalAtom);
  const desktopAvailable = isDesktopAccessAvailable();
  const accountKey = activeDesktopAccountKey(mx);
  const { snapshot, deviceSnapshot, loading } = useDesktopAccessSnapshot({
    accountKey,
    pollAccessibility: desktopAvailable,
  });
  const [selectedAgent, setSelectedAgent] = useState<RoomMindroomAgent>();
  const [relayTarget, setRelayTarget] = useState<RoomMindroomAgent>();
  const [resumeKey, setResumeKey] = useState(resumeControllerKey);
  const [limitsMode, setLimitsMode] = useState<'edit' | 'resume' | null>(
    resumeControllerKey === undefined ? null : 'resume'
  );
  const [justPaired, setJustPaired] = useState(false);
  const [step, setStep] = useState<DesktopPairingStep | null>(null);
  const [busyAction, setBusyAction] = useState<DesktopAccessBusyAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    []
  );

  const requesterId = mx.getUserId() ?? undefined;
  const ownership = useAgentOwnership(mx, agent ? [agent] : members);
  const agents = agent
    ? [{ ...agent, agentName: ownership.owned?.get(agent.userId)?.agentName ?? agent.agentName }]
    : resolveRoomAgents(members, requesterId, { owned: ownership.owned, snapshot });
  const availableAgents = accessibleAgents(agents, ownership.owned, snapshot, requesterId);
  const defaultAgent =
    (agents.length === 1 ? agents[0] : undefined) ??
    (ownership.kind === 'ready' && availableAgents.length === 1 ? availableAgents[0] : undefined);
  // An inconclusive check can hide a hosted agent from discovery, but must not erase its draft.
  const verifyingLimits = limitsMode !== null && ownership.kind !== 'ready';
  const activeAgent =
    relayTarget ??
    (selectedAgent
      ? (agents.find(({ userId }) => userId === selectedAgent.userId) ??
        (verifyingLimits ? selectedAgent : undefined))
      : defaultAgent);
  const ownedAgent = activeAgent && ownership.owned?.get(activeAgent.userId);
  const shared = ownedAgent?.source === 'shared';
  const pairedController = activeAgent
    ? findPairedController(snapshot, activeAgent.userId, requesterId, resumeKey)
    : undefined;
  const busy = busyAction !== null;
  const pairing = busyAction === 'pair' || busyAction === 'reconnect';
  const {
    section: roster,
    hasOtherComputer,
    pairingMissing,
    refreshRoster,
    onDisconnect,
  } = usePairedComputersRoster({
    mx,
    agent: activeAgent,
    owned: Boolean(ownedAgent),
    desktopAvailable,
    snapshot,
    pairedController,
    busy,
    pairing,
    runMutation,
    onDisconnected: (warning) => {
      setJustPaired(false);
      setError(warning);
    },
  });
  const needsReconnectForFull =
    !!pairedController && controllerNeedsReconnectForFullAccess(pairedController);
  const unavailable =
    desktopAvailable && !accountKey
      ? dt('featureUi.desktopAccess.settings.notSignedIn', 'Not signed in')
      : deviceSnapshot && deviceSnapshot.availability !== 'available'
        ? deviceSnapshot.helperError ||
          dt(
            'featureUi.desktopAccess.unavailable.description',
            'Mac Computer Access is not available on this device.'
          )
        : undefined;
  const limitsOpen = Boolean(
    limitsMode &&
    activeAgent &&
    (ownedAgent || verifyingLimits) &&
    !unavailable &&
    !pairingMissing &&
    (!resumeKey || pairedController)
  );
  useEffect(() => {
    onLimitsOpenChange?.(limitsOpen);
    if (!limitsOpen && limitsMode && limitsMode !== 'resume') setLimitsMode(null);
  }, [limitsMode, limitsOpen, onLimitsOpenChange]);
  const handleClose = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    onClose();
  };

  const openBrowserSettings = () => {
    handleClose();
    browserSettingsRequestSeq += 1;
    setSettingsModal({
      initialPage: SettingsPages.ThisMacPage,
      initialSetting: 'thisMacBrowserControl',
      requestId: `desktop-access:browser-control:${browserSettingsRequestSeq}`,
    });
  };

  const runPair = async (mode: 'full' | 'restricted', limits?: ChooseLimitsResult['limits']) => {
    if (!activeAgent || !ownedAgent || unavailable) return;
    setSelectedAgent(activeAgent);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusyAction(mode === 'full' && needsReconnectForFull ? 'reconnect' : 'pair');
    setError(null);
    setStep('requesting_offer');
    try {
      await pairAgentOnThisMac(
        mx,
        {
          agentUserId: activeAgent.userId,
          agentName: activeAgent.agentName,
          mode,
          ...(shared ? { sharedDisclosed: true } : {}),
          ...(limits ? { limits } : {}),
        },
        runUia,
        setStep,
        controller.signal
      );
      if (controller.signal.aborted) return;
      setLimitsMode(null);
      setJustPaired(true);
      refreshRoster();
    } catch (cause) {
      if (cause instanceof AuthenticationCancelled || controller.signal.aborted) return;
      setError(errorMessage(cause));
    } finally {
      setStep(null);
      setBusyAction(null);
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  async function runMutation(
    kind: Exclude<DesktopAccessBusyAction, 'pair' | 'reconnect'>,
    action: () => Promise<void>,
    describeError = errorMessage
  ) {
    setBusyAction(kind);
    setError(null);
    try {
      await action();
      return true;
    } catch (cause) {
      setError(describeError(cause));
      return false;
    } finally {
      setBusyAction(null);
    }
  }

  const updateLimits = (mode: 'full' | 'restricted', limits?: ChooseLimitsResult['limits']) => {
    if (!accountKey || !activeAgent || !ownedAgent || !pairedController || unavailable) return;
    void runMutation('update', async () => {
      await requireOwnedPairedController(mx, snapshot, pairedController, shared).catch(
        (cause: unknown) => {
          ownership.retry();
          throw cause;
        }
      );
      unwrapDesktopResult(
        await updateDesktopAccessLimits(
          {
            controllerKey: pairedController.controller_key,
            agentName: pairedController.allowed_agent_names[0] ?? activeAgent.agentName,
            mode,
            ...limits,
          },
          accountKey
        )
      );
      setLimitsMode(null);
    });
  };

  const handleSaveLimits = (result: ChooseLimitsResult) => {
    if (!activeAgent || !ownedAgent || unavailable) return;
    if (!pairedController || (result.mode === 'full' && needsReconnectForFull)) {
      void runPair(result.mode, result.limits);
      return;
    }
    updateLimits(result.mode, result.limits);
  };

  const loadingLabel = dt(
    'featureUi.desktopAccess.ownership.loading',
    'Verifying agent ownership...'
  );
  const ownershipError = dt(
    'featureUi.desktopAccess.ownership.error',
    'Could not verify agent ownership.'
  );
  const unownedAgent = dt(
    'featureUi.desktopAccess.ownership.unowned',
    'This agent does not belong to your account or a linked Local MindRoom installation.'
  );
  const restriction =
    unavailable ??
    (ownedAgent
      ? undefined
      : ownership.kind === 'error'
        ? ownershipError
        : ownership.kind === 'loading'
          ? loadingLabel
          : unownedAgent);
  const canEdit = !restriction && (!justPaired || pairingMissing);
  // Use the same gate for the Manage upgrade action and its approval summary.
  const canUpgrade =
    canEdit &&
    !pairingMissing &&
    pairedController !== undefined &&
    !isControllerFullAccess(snapshot, pairedController.controller_key) &&
    busyAction !== 'pair';
  const showApprovalSummary =
    desktopAvailable &&
    (limitsOpen || (pairedController ? canUpgrade : !resumeKey && !unavailable && !!ownedAgent));
  const openLimits = () => {
    if (!activeAgent) return;
    setSelectedAgent(activeAgent);
    setLimitsMode('edit');
    setError(null);
  };
  const removeStalePairing = () => {
    if (busy || !pairingMissing || unavailable || !ownedAgent || !accountKey || !pairedController)
      return;
    setSelectedAgent(activeAgent);
    void runMutation('pair-again', async () => {
      unwrapDesktopResult(
        await requireDesktopAccess().removeController(pairedController.controller_key, accountKey)
      );
      setJustPaired(false);
      setLimitsMode(null);
      setResumeKey(undefined);
    });
  };

  const showBlockedAgent =
    !relayTarget &&
    !limitsOpen &&
    (agents.length === 0 || (activeAgent && !ownedAgent && !pairedController));
  const manage = Boolean(desktopAvailable && pairedController && !limitsOpen && !showBlockedAgent);
  const scrollTitle = manage && !showApprovalSummary;
  const title = limitsOpen
    ? pairedController
      ? dt('featureUi.desktopAccess.title.editLimits', 'Edit limits')
      : dt('featureUi.desktopAccess.title.chooseLimits', 'Choose limits')
    : dt('featureUi.desktopAccess.title.default', 'Mac Computer Access');
  const identity = activeAgent && {
    agent: activeAgent.displayName,
    agentUserId: showApprovalSummary ? undefined : activeAgent.userId,
    agentDeviceId: pairedController?.device_id,
    installName: ownedAgent?.installName,
    shared,
  };
  const intro = identity && <MacAccessIdentity {...identity} />;
  const header = (
    <DesktopAccessModalHeader
      title={title}
      titleId={titleId}
      identity={
        activeAgent && {
          agentName: activeAgent.displayName,
          agentUserId: activeAgent.userId,
          shared,
        }
      }
      manage={manage}
      showApprovalSummary={showApprovalSummary}
      closeRef={closeRef}
      onClose={handleClose}
    />
  );

  const rosterView = roster && (
    <PairedComputersSection
      key={activeAgent?.userId}
      {...roster}
      showEmpty={!!pairedController}
      manage={manage}
    />
  );

  const renderContent = () => {
    if (resumeKey && !pairedController) {
      return (
        <DesktopAccessBlocked
          intro={intro}
          message={
            !loading
              ? dt(
                  'featureUi.desktopAccess.settings.resumeUnavailable',
                  'This connection is no longer ready to resume.'
                )
              : loadingLabel
          }
          loading={loading}
          onClose={handleClose}
        />
      );
    }
    if (showBlockedAgent || (!activeAgent && availableAgents.length === 0)) {
      const hasCandidates = agent !== undefined || members.length > 0;
      const loading = hasCandidates && ownership.kind === 'loading';
      const failed = hasCandidates && ownership.kind === 'error';
      const message = loading
        ? loadingLabel
        : failed
          ? ownershipError
          : agents.length === 0
            ? dt('featureUi.desktopAccess.empty.noAgents', 'No MindRoom agents found in this room.')
            : activeAgent
              ? unownedAgent
              : dt(
                  'featureUi.desktopAccess.ownership.noneOwned',
                  'None of the MindRoom agents in this room belong to your account or a linked Local MindRoom installation.'
                );
      return (
        <DesktopAccessBlocked
          intro={intro}
          message={message}
          loading={loading}
          warning={failed}
          onRetry={failed ? ownership.retry : undefined}
          onClose={handleClose}
        />
      );
    }

    if (!activeAgent) {
      return (
        <DesktopAccessAgentPicker
          agents={availableAgents}
          snapshot={snapshot}
          requesterId={requesterId}
          ownershipError={ownership.kind === 'error' ? ownershipError : undefined}
          onRetry={ownership.retry}
          onClose={handleClose}
          onChoose={(agent) => {
            setSelectedAgent(agent);
            setError(null);
            setLimitsMode(null);
            setJustPaired(false);
          }}
        />
      );
    }

    if (!desktopAvailable) {
      return (
        <BrowserPairSection
          key={activeAgent.userId}
          intro={intro}
          mx={mx}
          agent={activeAgent}
          requireShared={shared || undefined}
          roster={roster}
          rosterBusy={busy}
          rosterError={error}
          onPaired={refreshRoster}
          onRelayTargetChange={(target) => {
            setRelayTarget(target);
            if (target) {
              setSelectedAgent(target);
              setError(null);
            }
          }}
          onClose={handleClose}
        />
      );
    }

    if (unavailable && !pairedController) {
      return (
        <DesktopAccessBlocked intro={intro} message={unavailable} warning onClose={handleClose} />
      );
    }

    const progressText = step ? desktopAccessProgressText(dt, step, activeAgent.displayName) : null;
    if (limitsOpen) {
      return (
        <ChooseLimitsForm
          key={activeAgent.userId}
          agentName={activeAgent.displayName}
          intro={intro}
          snapshot={snapshot}
          controllerKey={pairedController?.controller_key}
          reviewingResume={limitsMode === 'resume'}
          needsReconnectForFull={needsReconnectForFull}
          progressText={progressText ?? (ownership.kind === 'loading' ? loadingLabel : null)}
          busy={busy}
          saveDisabled={!ownedAgent}
          error={ownership.kind === 'error' ? ownershipError : error}
          onOpenBrowserSettings={pairedController ? openBrowserSettings : undefined}
          onRetry={ownership.kind === 'error' ? ownership.retry : undefined}
          submitLabel={
            pairedController
              ? dt('featureUi.desktopAccess.limits.saveChanges', 'Save limits')
              : undefined
          }
          onSave={handleSaveLimits}
          onCancel={() => {
            setLimitsMode(null);
            setError(null);
          }}
        />
      );
    }

    if (pairedController && snapshot && identity) {
      return (
        <DesktopAccessManage
          header={scrollTitle ? header : undefined}
          identity={identity}
          controllerKey={pairedController.controller_key}
          snapshot={snapshot}
          restriction={restriction}
          pairingMissing={pairingMissing}
          needsReconnectForFull={needsReconnectForFull}
          progressText={progressText}
          onRetry={!unavailable && ownership.kind === 'error' ? ownership.retry : undefined}
          canEdit={canEdit}
          canUpgrade={canUpgrade}
          busyAction={busyAction}
          error={error}
          onClose={handleClose}
          onEdit={pairingMissing ? removeStalePairing : openLimits}
          onUpgrade={() => {
            if (needsReconnectForFull) void runPair('full');
            else updateLimits('full');
          }}
          roster={rosterView}
          onDisconnect={onDisconnect}
        />
      );
    }

    return (
      <DesktopAccessConsent
        intro={intro}
        agent={activeAgent.displayName}
        busy={busy}
        pairing={pairing}
        progressText={progressText}
        error={error}
        roster={rosterView}
        hasOtherComputer={hasOtherComputer}
        onPair={() => void runPair('full')}
        onLimits={openLimits}
        onClose={handleClose}
      />
    );
  };

  return (
    <>
      {!scrollTitle && header}
      {renderContent()}
    </>
  );
}
