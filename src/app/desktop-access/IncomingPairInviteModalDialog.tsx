import { useEffect, useState } from 'react';
import classNames from 'classnames';
import { Text } from 'folds';
import {
  AuthenticationCancelled,
  useAuthenticatedAction,
} from '../account/uia/useAuthenticatedAction';
import { hasDesktopGuiPolicy } from '../lib/desktopAccessStatus';
import type { DesktopAccessMode } from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { Modal500 } from '../ui/Modal500';
import { ChooseLimitsForm, type ChooseLimitsResult } from './ChooseLimitsForm';
import { useDesktopAccessSnapshot, type DesktopAccessLimits } from './desktopAccessController';
import { fullAccessDisclosure, useDesktopT } from './desktopAccessHelpers';
import { DesktopAccessModalHeader, MacAccessIdentity } from './DesktopAccessModalHeader';
import {
  approveIncomingPairInvite,
  declineIncomingPairInvite,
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

type InviteOutcome = ReturnType<typeof inviteIdentity> &
  ({ kind: 'paired'; mode: DesktopAccessMode } | { kind: 'error'; message: string });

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
  const { run: runUia, prompt: uiaPrompt } = useAuthenticatedAction();
  const [showLimits, setShowLimits] = useState(false);
  const [busyAction, setBusyAction] = useState<'approve' | 'decline' | null>(null);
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

  if (!incoming && !outcome) return uiaPrompt;

  const busy = busyAction !== null;

  const handleDecline = async () => {
    if (!incoming || busy) return;
    setBusyAction('decline');
    setError(null);
    try {
      await declineIncomingPairInvite(mx, incoming);
      setShowLimits(false);
    } catch (cause) {
      setError(errorMessage(cause));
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

  const identity = outcome ?? (incoming && inviteIdentity(incoming));
  const intro = identity && (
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
  const title =
    outcome?.kind === 'error'
      ? dt('featureUi.desktopAccess.incoming.failedTitle', 'Could not pair')
      : outcome?.kind === 'paired'
        ? dt('featureUi.desktopAccess.title.default', 'Mac Computer Access')
        : showLimits
          ? dt('featureUi.desktopAccess.title.chooseLimits', 'Choose limits')
          : dt('featureUi.desktopAccess.incoming.title', 'Pairing request');

  const renderContent = () => {
    if (outcome) {
      const guiReady = deviceSnapshot?.permissions.gui_permissions_ready;
      return (
        <MacAccessPanel
          footer={
            <MacAccessButton tone="primary" onClick={handleClose}>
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
            { requester: requester }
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
        onSave={(result: ChooseLimitsResult) => void handleApprove(result.mode, result.limits)}
        onCancel={() => {
          setShowLimits(false);
          setError(null);
        }}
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
              onClick={() => void handleApprove('full')}
            >
              {dt('featureUi.desktopAccess.actions.allowFullAccess', 'Allow Full Access')}
            </MacAccessButton>
            <MacAccessButton
              disabled={busy}
              onClick={() => {
                setShowLimits(true);
                setError(null);
              }}
            >
              {dt('featureUi.desktopAccess.actions.chooseLimits', 'Choose limits...')}
            </MacAccessButton>
            <MacAccessButton fill="None" disabled={busy} onClick={() => void handleDecline()}>
              {dt('featureUi.desktopAccess.incoming.decline', 'Decline')}
            </MacAccessButton>
          </>
        }
      >
        {verification}
        <Text size="T300">{fullAccessDisclosure(dt, agentName)}</Text>
      </MacAccessPanel>
    );
  };

  return (
    <>
      <Modal500
        requestClose={handleClose}
        fitContent
        focusDialog
        narrow={!showLimits}
        className={classNames(css.ModalDialog, showLimits && css.ModalDialogLimits)}
      >
        <DesktopAccessModalHeader title={title} onClose={handleClose} />
        {renderContent()}
      </Modal500>
      {uiaPrompt}
    </>
  );
}
