import classNames from 'classnames';
import type { ComponentProps, ReactNode } from 'react';
import { Box, Icon, Icons, Text } from 'folds';
import {
  fullAccessControlState,
  hasDesktopGuiPolicy,
  type ScopedDesktopAccess,
} from '../lib/desktopAccessStatus';
import { SectionLabel } from '../ui/kit/PropertyList';
import { MacAccessIdentity } from './DesktopAccessModalHeader';
import type { DesktopPairingStep } from './desktopAccessController';
import {
  findPairedController,
  fullAccessDisclosure,
  isControllerFullAccess,
  useDesktopT,
  type DesktopT,
  type RoomMindroomAgent,
} from './desktopAccessHelpers';
import {
  MacAccessButton,
  MacAccessNotice,
  MacAccessPanel,
  MacAccessProgress,
  waitingForPermissions,
} from './MacAccessPanel';
import { PermissionsRow } from './PermissionsRow';
import * as css from './desktopAccess.css';

export const desktopAccessProgressText = (
  dt: DesktopT,
  step: DesktopPairingStep,
  agent: string
): string => {
  const labels: Record<DesktopPairingStep, string> = {
    requesting_offer: dt(
      'featureUi.desktopAccess.steps.requestingOffer',
      'Contacting {{agent}}...',
      { agent }
    ),
    signing_in: dt('featureUi.desktopAccess.steps.signingIn', 'Signing in on this Mac...'),
    pairing: dt('featureUi.desktopAccess.steps.pairing', 'Pairing with {{agent}}...', { agent }),
    confirming: dt('featureUi.desktopAccess.steps.confirming', 'Confirming pairing...'),
    finishing: dt('featureUi.desktopAccess.steps.finishing', 'Activating access...'),
  };
  return labels[step];
};

const TryAgain = ({ onClick }: { onClick: () => void }) => {
  const dt = useDesktopT();
  return (
    <MacAccessButton tone="primary" onClick={onClick}>
      {dt('featureUi.desktopAccess.actions.tryAgain', 'Try again')}
    </MacAccessButton>
  );
};

export function DesktopAccessBlocked({
  intro,
  message,
  loading,
  warning,
  onRetry,
  onClose,
}: {
  intro?: ReactNode;
  message: string;
  loading?: boolean;
  warning?: boolean;
  onRetry?: () => void;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  return (
    <MacAccessPanel
      footer={
        <>
          {onRetry && <TryAgain onClick={onRetry} />}
          <MacAccessButton fill="None" onClick={onClose}>
            {loading
              ? dt('featureUi.desktopAccess.actions.cancel', 'Cancel')
              : dt('featureUi.desktopAccess.actions.close', 'Close')}
          </MacAccessButton>
        </>
      }
    >
      {intro}
      {loading ? (
        <MacAccessProgress>{message}</MacAccessProgress>
      ) : warning ? (
        <MacAccessNotice>{message}</MacAccessNotice>
      ) : (
        <Text size="T300">{message}</Text>
      )}
    </MacAccessPanel>
  );
}

const fullControlLabel = (dt: DesktopT, state: ReturnType<typeof fullAccessControlState>) => {
  if (state === 'active')
    return dt('featureUi.desktopAccess.status.fullAccessActive', 'Full Access active');
  if (state === 'paused')
    return dt('featureUi.desktopAccess.status.controlPaused', 'Control paused');
  return dt('featureUi.desktopAccess.settings.statusStopped', 'Stopped');
};

export function DesktopAccessAgentPicker({
  agents,
  snapshot,
  requesterId,
  ownershipError,
  onRetry,
  onChoose,
  onClose,
}: {
  agents: RoomMindroomAgent[];
  snapshot: ScopedDesktopAccess | null;
  requesterId?: string;
  ownershipError?: string;
  onRetry: () => void;
  onChoose: (agent: RoomMindroomAgent) => void;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  const guiReady = snapshot?.permissions.gui_permissions_ready ?? false;
  const shellReady = Boolean(snapshot?.status?.shell.ready);
  return (
    <MacAccessPanel
      footer={
        <MacAccessButton fill="None" onClick={onClose}>
          {dt('featureUi.desktopAccess.actions.cancel', 'Cancel')}
        </MacAccessButton>
      }
    >
      {ownershipError ? (
        <Box direction="Column" alignItems="Start" gap="200">
          <MacAccessNotice>{ownershipError}</MacAccessNotice>
          <TryAgain onClick={onRetry} />
        </Box>
      ) : (
        <Text size="T300">
          {dt(
            'featureUi.desktopAccess.picker.subtitle',
            'Choose which agent in this room should connect to this Mac.'
          )}
        </Text>
      )}
      <Box direction="Column" gap="100">
        {agents.map((agent) => {
          const existing = findPairedController(snapshot, agent.userId, requesterId);
          let status: string | undefined;
          if (existing) {
            status = !isControllerFullAccess(snapshot, existing.controller_key)
              ? dt('featureUi.desktopAccess.status.restricted', 'Restricted')
              : guiReady
                ? fullControlLabel(dt, fullAccessControlState(snapshot, existing.controller_key))
                : shellReady
                  ? dt('featureUi.desktopAccess.status.shellReady', 'Shell ready')
                  : dt('featureUi.desktopAccess.status.permissionsNeeded', 'Permissions needed');
          }
          return (
            <MacAccessButton
              key={agent.userId}
              fill="None"
              className={css.PickerRow}
              after={<Icon size="100" src={Icons.ChevronRight} data-directional aria-hidden />}
              onClick={() => onChoose(agent)}
            >
              <span className={css.WrapText}>
                <Text as="span" size="T300">
                  <bdi>{agent.displayName}</bdi>
                </Text>
                <Text as="span" size="T200" priority="300" className={css.PickerDetail}>
                  <bdi dir="ltr">{agent.userId}</bdi>
                </Text>
                {status && (
                  <Text as="span" size="T200" priority="300" className={css.Block}>
                    {status}
                  </Text>
                )}
              </span>
            </MacAccessButton>
          );
        })}
      </Box>
    </MacAccessPanel>
  );
}

const FullAccessDisclosure = ({
  agent,
  upgrade,
}: {
  agent: string;
  upgrade?: 'switch' | 'reconnect';
}) => {
  const dt = useDesktopT();
  return (
    <Box direction="Column" gap="200">
      {upgrade && (
        <SectionLabel>
          {upgrade === 'reconnect'
            ? dt(
                'featureUi.desktopAccess.consent.reconnectHeading',
                'Reconnect required for Full Access'
              )
            : dt('featureUi.desktopAccess.consent.upgradeHeading', 'Switching to Full Access')}
        </SectionLabel>
      )}
      {upgrade === 'reconnect' && (
        <Text size="T300">
          {dt(
            'featureUi.desktopAccess.consent.reconnectDescription',
            'This connection was set up with an older version of MindRoom. Reconnect {{agent}} once to re-enable persistent Full Access.',
            { agent: agent }
          )}
        </Text>
      )}
      <Text size="T300">{fullAccessDisclosure(dt, agent)}</Text>
    </Box>
  );
};

export type DesktopAccessBusyAction =
  'pair' | 'reconnect' | 'pair-again' | 'update' | 'disconnect' | 'roster';

export function DesktopAccessManage({
  header,
  identity,
  controllerKey,
  snapshot,
  restriction,
  pairingMissing,
  needsReconnectForFull,
  progressText,
  onRetry,
  canEdit,
  canUpgrade,
  busyAction,
  error,
  roster,
  onDisconnect,
  onEdit,
  onUpgrade,
  onClose,
}: {
  header: ReactNode;
  identity: ComponentProps<typeof MacAccessIdentity>;
  controllerKey: string;
  snapshot: ScopedDesktopAccess;
  restriction?: string;
  pairingMissing: boolean;
  needsReconnectForFull: boolean;
  progressText: string | null;
  onRetry?: () => void;
  canEdit: boolean;
  canUpgrade: boolean;
  busyAction: DesktopAccessBusyAction | null;
  error: string | null;
  roster?: ReactNode;
  onDisconnect?: () => void;
  onEdit: () => void;
  onUpgrade: () => void;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  const isFullAccess = isControllerFullAccess(snapshot, controllerKey);
  const control = fullAccessControlState(snapshot, controllerKey);
  const config = snapshot.status?.config;
  const guiConfigured = Boolean(config?.allowed_app_ids.length);
  const waitingForGui = guiConfigured && !snapshot.permissions.gui_permissions_ready;
  const shellReady = snapshot.status?.shell.ready ?? false;
  const foldersConfigured = Boolean(config?.file_roots.length);
  const bridgeState = snapshot.status?.bridge.state;
  const bridgeRunning =
    snapshot.helperRunning &&
    config?.enabled &&
    (bridgeState === 'observe_only' || bridgeState === 'control');
  let activeLabel: string | undefined;
  let statusNotice: string | undefined;
  if (!pairingMissing && snapshot.availability === 'available') {
    if (waitingForGui) {
      statusNotice = waitingForPermissions(dt, shellReady);
    } else if (isFullAccess && (control !== null || !bridgeRunning)) {
      const label = fullControlLabel(dt, control);
      if (control === 'active') activeLabel = label;
      else statusNotice = label;
    } else if (!guiConfigured && shellReady) {
      activeLabel = dt('featureUi.desktopAccess.status.shellReady', 'Shell ready');
    } else if (guiConfigured || (foldersConfigured && bridgeRunning)) {
      activeLabel = dt(
        'featureUi.desktopAccess.banner.restrictedActive',
        'Restricted access active on this Mac.'
      );
    } else if (foldersConfigured) {
      statusNotice = dt('featureUi.desktopAccess.settings.statusStopped', 'Stopped');
    }
  }
  // The helper can publish a new pairing ID before the Full Access handshake finishes.
  const showReconnectForFull = needsReconnectForFull || busyAction === 'reconnect';
  const busy = busyAction !== null;
  const inlineActions = !canUpgrade && !pairingMissing;
  const done = (
    <MacAccessButton
      key="done"
      tone={inlineActions || pairingMissing ? 'neutral' : 'primary'}
      fill={pairingMissing ? 'None' : undefined}
      disabled={busy}
      onClick={onClose}
    >
      {dt('featureUi.desktopAccess.actions.done', 'Done')}
    </MacAccessButton>
  );
  const edit = canEdit && (
    <MacAccessButton
      key="edit"
      tone={pairingMissing ? 'primary' : 'neutral'}
      fill={inlineActions ? 'None' : undefined}
      disabled={busy}
      pending={busyAction === 'pair-again'}
      onClick={onEdit}
    >
      {pairingMissing
        ? dt('featureUi.desktopAccess.computers.pairAgain', 'Pair this Mac again')
        : dt('featureUi.desktopAccess.actions.editLimits', 'Edit limits...')}
    </MacAccessButton>
  );
  const upgrade = canUpgrade && (
    <MacAccessButton
      key="upgrade"
      disabled={busy}
      pending={busyAction === (showReconnectForFull ? 'reconnect' : 'update')}
      onClick={onUpgrade}
    >
      {showReconnectForFull
        ? dt('featureUi.desktopAccess.actions.reconnectForFull', 'Reconnect for Full Access')
        : dt('featureUi.desktopAccess.actions.switchToFull', 'Switch to Full Access')}
    </MacAccessButton>
  );
  const disconnect = onDisconnect && (
    <MacAccessButton
      key="disconnect"
      tone="critical"
      fill="None"
      disabled={busy}
      pending={busyAction === 'disconnect'}
      onClick={onDisconnect}
    >
      {dt('featureUi.desktopAccess.actions.disconnect', 'Disconnect')}
    </MacAccessButton>
  );
  // Keep the same controls mounted when an ownership result adds or removes the upgrade action.
  const actions = inlineActions
    ? [disconnect, edit, done]
    : pairingMissing
      ? [edit, disconnect, done]
      : [done, edit, upgrade, disconnect];
  return (
    <MacAccessPanel
      header={header}
      inlineActions={inlineActions}
      feedback={
        <>
          <MacAccessProgress>{progressText}</MacAccessProgress>
          {error && <MacAccessNotice tone="critical">{error}</MacAccessNotice>}
        </>
      }
      footer={actions}
    >
      <MacAccessIdentity
        {...identity}
        compact
        status={
          activeLabel && (
            <Text
              as="span"
              size="T200"
              className={classNames(css.StatusPill, css.StatusPillTone.active, css.ManageStatus)}
            >
              {activeLabel}
            </Text>
          )
        }
      />
      {pairingMissing ? (
        <MacAccessNotice>
          {(snapshot.status?.config.controllers.length ?? 0) <= 1
            ? dt(
                'featureUi.desktopAccess.computers.missingThisMacLastController',
                'This Mac is no longer paired with this agent. Pairing again or disconnecting removes this stale entry and clears saved local settings on this Mac.'
              )
            : dt(
                'featureUi.desktopAccess.computers.missingThisMac',
                'This Mac is no longer paired with this agent. Pairing again or disconnecting removes this stale entry so you can reconnect.'
              )}
        </MacAccessNotice>
      ) : (
        statusNotice && (
          <Box direction="Column" gap="100">
            {!isFullAccess && waitingForGui && (
              <SectionLabel>
                {dt('featureUi.desktopAccess.status.restricted', 'Restricted')}
              </SectionLabel>
            )}
            <MacAccessNotice alert={false}>{statusNotice}</MacAccessNotice>
          </Box>
        )
      )}
      {restriction ? (
        <Box direction="Column" alignItems="Start" gap="200">
          <MacAccessNotice>{restriction}</MacAccessNotice>
          {onRetry && <TryAgain onClick={onRetry} />}
        </Box>
      ) : (
        !pairingMissing &&
        guiConfigured && (
          <PermissionsRow
            snapshot={snapshot}
            compact
            offerDirectCapture={!busy && hasDesktopGuiPolicy(config)}
          />
        )
      )}
      {canUpgrade && (
        <FullAccessDisclosure
          agent={identity.agent}
          upgrade={showReconnectForFull ? 'reconnect' : 'switch'}
        />
      )}
      {roster}
    </MacAccessPanel>
  );
}

export function DesktopAccessConsent({
  intro,
  agent,
  busy,
  pairing,
  progressText,
  error,
  roster,
  hasOtherComputer,
  onPair,
  onLimits,
  onClose,
}: {
  intro: ReactNode;
  agent: string;
  busy: boolean;
  pairing: boolean;
  progressText: string | null;
  error: string | null;
  roster?: ReactNode;
  hasOtherComputer?: boolean;
  onPair: () => void;
  onLimits: () => void;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  return (
    <MacAccessPanel
      feedback={
        <>
          <MacAccessProgress>{progressText}</MacAccessProgress>
          {error && <MacAccessNotice tone="critical">{error}</MacAccessNotice>}
        </>
      }
      footer={
        <>
          <MacAccessButton tone="primary" disabled={busy} pending={pairing} onClick={onPair}>
            {dt('featureUi.desktopAccess.actions.allowFullAccess', 'Allow Full Access')}
          </MacAccessButton>
          <MacAccessButton disabled={busy} onClick={onLimits}>
            {dt('featureUi.desktopAccess.actions.chooseLimits', 'Choose limits...')}
          </MacAccessButton>
          <MacAccessButton fill="None" onClick={onClose}>
            {dt('featureUi.desktopAccess.actions.cancel', 'Cancel')}
          </MacAccessButton>
        </>
      }
    >
      {intro}
      <FullAccessDisclosure agent={agent} />
      {hasOtherComputer && (
        <Text size="T300" priority="300">
          {dt(
            'featureUi.desktopAccess.computers.addNote',
            'Pairing this Mac adds it alongside the computers already paired. They stay connected.'
          )}
        </Text>
      )}
      {roster}
    </MacAccessPanel>
  );
}
