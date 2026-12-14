import { useEffect, useState } from 'react';
import classNames from 'classnames';
import { Text } from 'folds';
import { useStore } from 'jotai';
import {
  AuthenticationCancelled,
  useAuthenticatedAction,
} from '../account/uia/useAuthenticatedAction';
import { hasDesktopGuiPolicy, type ScopedDesktopAccess } from '../lib/desktopAccessStatus';
import type { DesktopAccessMode, DesktopAccessSnapshot } from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { Modal500 } from '../ui/Modal500';
import { ChooseLimitsForm } from './ChooseLimitsForm';
import { useDesktopAccessSnapshot, type DesktopAccessLimits } from './desktopAccessController';
import { fullAccessDisclosure, useDesktopT } from './desktopAccessHelpers';
import { DesktopAccessModalHeader, MacAccessIdentity } from './DesktopAccessModalHeader';
import {
  approveIncomingPairInvite,
  declineIncomingPairInvite,
  incomingPairInviteAtom,
  type IncomingPairInvite,
} from './macPairInvite';
import {
  MacAccessButton,
  MacAccessNotice,
  MacAccessPanel,
  VerificationCode,
  waitingForPermissions,
} from './MacAccessPanel';
import { PermissionsRow } from './PermissionsRow';
import * as css from './desktopAccess.css';

const inviteIdentity = ({ invite, senderDeviceId, installName, shared }: IncomingPairInvite) => ({
  agentName: invite.agent_name,
  agentUserId: invite.agent_user_id,
  requester: invite.requester_label,
  requesterDeviceId: senderDeviceId,
  agentDeviceId: invite.controller.device_id,
  installName,
  shared,
});

type InviteIdentity = ReturnType<typeof inviteIdentity>;
type InviteOutcome = InviteIdentity &
  ({ kind: 'paired'; mode: DesktopAccessMode } | { kind: 'error'; message: string });

type BusyAction = 'approve' | 'decline' | null;

/** Local Mac consent sheet for a verified browser-to-Mac pairing invite (`pair_invite.v1`). */
export function IncomingPairInviteModalDialog({
  accountKey,
  incoming,
  onDismiss,
}: {
  accountKey: string;
  incoming: IncomingPairInvite | null;
  onDismiss: () => void;
}) {
  const dt = useDesktopT();
  const mx = useMatrixClient();
  const store = useStore();
  const { run: runUia, prompt: uiaPrompt } = useAuthenticatedAction();
  const [showLimits, setShowLimits] = useState(false);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [outcome, setOutcome] = useState<InviteOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { snapshot, deviceSnapshot } = useDesktopAccessSnapshot({
    accountKey,
    pollAccessibility: outcome?.kind === 'paired',
  });

  const inviteNonce = incoming?.invite.nonce;
  useEffect(() => {
    if (!inviteNonce) return;
    setShowLimits(false);
    setOutcome(null);
    setError(null);
  }, [inviteNonce]);

  useEffect(() => {
    if (!incoming && !outcome && busyAction === null) {
      onDismiss();
    }
  }, [busyAction, incoming, onDismiss, outcome]);

  const identity = outcome ?? (incoming && inviteIdentity(incoming));
  if (!identity) return uiaPrompt;

  const busy = busyAction !== null;

  const handleDecline = async () => {
    if (!incoming || busy) return;
    setBusyAction('decline');
    setError(null);
    try {
      await declineIncomingPairInvite(mx, incoming, store);
      setShowLimits(false);
    } catch (cause) {
      const message = errorMessage(cause);
      // Decline consumes the invite before sending the response. Keep the error visible without it.
      if (store.get(incomingPairInviteAtom) === null) {
        setShowLimits(false);
        setOutcome({ kind: 'error', ...inviteIdentity(incoming), message });
      } else {
        setError(message);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleApprove = async (mode: DesktopAccessMode, limits?: DesktopAccessLimits) => {
    if (!incoming || busy) return;
    const identity = inviteIdentity(incoming);
    setBusyAction('approve');
    setError(null);
    try {
      await approveIncomingPairInvite(mx, incoming, runUia, mode, limits);
      setShowLimits(false);
      setOutcome({ kind: 'paired', ...identity, mode });
    } catch (cause) {
      if (cause instanceof AuthenticationCancelled) return;
      setShowLimits(false);
      setOutcome({ kind: 'error', ...identity, message: errorMessage(cause) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleClose = () => {
    if (outcome) {
      setOutcome(null);
      return;
    }
    void handleDecline();
  };

  const title =
    outcome?.kind === 'error'
      ? dt('featureUi.desktopAccess.incoming.failedTitle', 'Could not pair')
      : outcome?.kind === 'paired'
        ? dt('featureUi.desktopAccess.title.default', 'Mac Computer Access')
        : showLimits
          ? dt('featureUi.desktopAccess.title.chooseLimits', 'Choose limits')
          : dt('featureUi.desktopAccess.incoming.title', 'Pairing request');

  return (
    <>
      <Modal500
        requestClose={handleClose}
        closeDisabled={busy}
        fitContent
        focusDialog
        narrow={!showLimits}
        className={classNames(css.ModalDialog, showLimits && css.ModalDialogLimits)}
      >
        <DesktopAccessModalHeader
          title={title}
          identity={identity}
          showApprovalSummary={!outcome && !!incoming}
          verificationCode={incoming?.invite.sas_code}
          closeDisabled={busy}
          onClose={handleClose}
        />
        <IncomingPairInviteBody
          identity={identity}
          incoming={incoming}
          outcome={outcome}
          showLimits={showLimits}
          busyAction={busyAction}
          error={error}
          snapshot={snapshot}
          deviceSnapshot={deviceSnapshot}
          onClose={handleClose}
          onApprove={handleApprove}
          onLimitsChange={(open) => {
            setShowLimits(open);
            setError(null);
          }}
        />
      </Modal500>
      {uiaPrompt}
    </>
  );
}

function IncomingPairInviteBody({
  identity,
  incoming,
  outcome,
  showLimits,
  busyAction,
  error,
  snapshot,
  deviceSnapshot,
  onClose,
  onApprove,
  onLimitsChange,
}: {
  identity: InviteIdentity;
  incoming: IncomingPairInvite | null;
  outcome: InviteOutcome | null;
  showLimits: boolean;
  busyAction: BusyAction;
  error: string | null;
  snapshot: ScopedDesktopAccess | null;
  deviceSnapshot: DesktopAccessSnapshot | null;
  onClose: () => void;
  onApprove: (mode: DesktopAccessMode, limits?: DesktopAccessLimits) => Promise<void>;
  onLimitsChange: (open: boolean) => void;
}) {
  const dt = useDesktopT();
  const busy = busyAction !== null;
  const intro = (
    <MacAccessIdentity
      agent={identity.agentName}
      agentUserId={identity.agentUserId}
      agentDeviceId={identity.agentDeviceId}
      requester={identity.requester}
      requesterDeviceId={identity.requesterDeviceId}
      installName={identity.installName}
      shared={identity.shared}
    />
  );

  if (outcome) {
    const guiReady = deviceSnapshot?.permissions.gui_permissions_ready;
    return (
      <MacAccessPanel
        footer={
          <MacAccessButton tone="primary" onClick={onClose}>
            {outcome.kind === 'error'
              ? dt('featureUi.desktopAccess.actions.close', 'Close')
              : dt('featureUi.desktopAccess.actions.done', 'Done')}
          </MacAccessButton>
        }
      >
        {intro}
        {outcome.kind === 'error' ? (
          <MacAccessNotice tone="critical">{outcome.message}</MacAccessNotice>
        ) : (
          deviceSnapshot && (
            <>
              <MacAccessNotice tone={guiReady ? 'success' : 'warning'} alert={false}>
                {!guiReady
                  ? waitingForPermissions(dt, Boolean(snapshot?.status?.shell.ready))
                  : outcome.mode === 'full'
                    ? dt('featureUi.desktopAccess.status.fullAccessActive', 'Full Access active')
                    : dt(
                        'featureUi.desktopAccess.banner.restrictedActive',
                        'Restricted access active on this Mac.'
                      )}
              </MacAccessNotice>
              <PermissionsRow
                snapshot={deviceSnapshot}
                offerDirectCapture={hasDesktopGuiPolicy(snapshot?.status?.config)}
              />
            </>
          )
        )}
      </MacAccessPanel>
    );
  }
  if (!incoming) return null;
  const { agent_name: agentName, requester_label: requester, sas_code: code } = incoming.invite;
  const verification = (
    <>
      {intro}
      <VerificationCode code={code} testId="incoming-sas-code" />
      <Text size="T300">
        {dt(
          'featureUi.desktopAccess.incoming.sasHint',
          'Make sure this 6-digit code matches {{requester}} before approving.',
          { requester }
        )}
      </Text>
    </>
  );
  return showLimits ? (
    <ChooseLimitsForm
      agentName={agentName}
      intro={verification}
      snapshot={snapshot}
      busy={busy}
      error={error}
      onSave={({ mode, limits }) => void onApprove(mode, limits)}
      onCancel={() => onLimitsChange(false)}
    />
  ) : (
    <MacAccessPanel
      feedback={error && <MacAccessNotice tone="critical">{error}</MacAccessNotice>}
      footer={
        <>
          <MacAccessButton
            tone="primary"
            disabled={busy}
            pending={busyAction === 'approve'}
            onClick={() => void onApprove('full')}
          >
            {dt('featureUi.desktopAccess.actions.allowFullAccess', 'Allow Full Access')}
          </MacAccessButton>
          <MacAccessButton disabled={busy} onClick={() => onLimitsChange(true)}>
            {dt('featureUi.desktopAccess.actions.chooseLimits', 'Choose limits...')}
          </MacAccessButton>
          <MacAccessButton fill="None" disabled={busy} onClick={onClose}>
            {dt('featureUi.desktopAccess.incoming.decline', 'Decline')}
          </MacAccessButton>
        </>
      }
    >
      {verification}
      <Text size="T300">{fullAccessDisclosure(dt, agentName)}</Text>
    </MacAccessPanel>
  );
}
