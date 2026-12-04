import { useEffect, useRef, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import classNames from 'classnames';
import { Box, Button, Spinner, Text, color } from 'folds';
import { useSetAtom } from 'jotai';
import {
  FULL_ACCESS_REVIEW_REQUIRED,
  fullAccessControlState,
  hasActiveControlAuthority,
  hasSharedFullAccessCapabilities,
  listOtherAccountSnapshots,
} from '../lib/desktopAccessStatus';
import type { DesktopAccessControllerConfig, DesktopAccessSnapshot } from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { isDesktopAccessAvailable } from '../lib/nativeShell';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';
import { SettingTile } from '../ui/SettingTile';
import { AdvancedFold } from '../ui/settings/AdvancedFold';
import { SettingsPageFrame, type SettingsPageProps } from '../ui/settings/SettingsPageFrame';
import { SettingsSection } from '../ui/settings/SettingsSection';
import { requireOwnedPairedController } from './agentOwnership';
import {
  activeDesktopAccountKey,
  disconnectAgentFromThisMac,
  requireDesktopAccess,
  unwrapDesktopResult,
  updateDesktopAccessLimits,
  useDesktopAccessSnapshot,
} from './desktopAccessController';
import {
  controllerNeedsReconnectForFullAccess,
  extractAgentName,
  isControllerFullAccess,
  useDesktopT,
} from './desktopAccessHelpers';
import { BrowserControlSection } from './BrowserControlSection';
import { ExtensionSetupTile } from './ExtensionSetupTile';
import { PermissionsRow } from './PermissionsRow';
import { ShellTokenizedText } from './ShellTokens';
import * as css from './desktopAccess.css';

type StatusPillInfo = {
  label: string;
  tone: keyof typeof css.StatusPillTone;
};

type AccountAccess = Pick<DesktopAccessSnapshot, 'status' | 'consent'>;

const hasRevocableAccess = ({ status, consent }: AccountAccess): boolean =>
  Boolean(
    status?.config.controllers.length ||
    Object.keys(consent).length ||
    status?.bridge.state === 'control' ||
    status?.bridge.state === 'observe_only' ||
    status?.bridge.state === 'stopping' ||
    status?.browser?.extension === 'connected'
  );

const hasAccountAccess = (account: AccountAccess): boolean =>
  hasRevocableAccess(account) || account.status?.pairing.session_state === 'ready';

/** Settings -> This Mac: account-scoped controls and device-wide permissions and revoke-all. */
export function ThisMacSettingsPage(props: SettingsPageProps) {
  const mx = useMatrixClient();
  const accountKey = activeDesktopAccountKey(mx);
  return <ThisMacSettings key={accountKey} {...props} mx={mx} accountKey={accountKey} />;
}

function ThisMacSettings({
  requestClose,
  mx,
  accountKey,
}: SettingsPageProps & { mx: MatrixClient; accountKey: string | null }) {
  const dt = useDesktopT();
  const setModalRequest = useSetAtom(desktopAccessModalAtom);
  const desktopAvailable = isDesktopAccessAvailable();
  const {
    snapshot,
    deviceSnapshot,
    error: loadError,
    applySnapshot,
  } = useDesktopAccessSnapshot({
    accountKey,
    pollAccessibility: desktopAvailable,
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const available =
    desktopAvailable && (deviceSnapshot === null || deviceSnapshot.availability === 'available');
  const supportsMultiAccount = deviceSnapshot?.supportsMultiAccount === true;
  const otherAccounts = accountKey
    ? listOtherAccountSnapshots(deviceSnapshot, accountKey).filter(hasAccountAccess)
    : [];
  const controllers = snapshot?.status?.config.controllers ?? [];
  const handles = snapshot?.status?.shell.handles ?? [];
  const bridgeState = snapshot?.status?.bridge.state ?? 'stopped';
  const bridgeActive =
    snapshot?.helperRunning && (bridgeState === 'observe_only' || bridgeState === 'control');
  const hasAnyFullConsent = controllers.some((ctrl) =>
    isControllerFullAccess(snapshot, ctrl.controller_key)
  );
  const guiReady = deviceSnapshot?.permissions.gui_permissions_ready ?? false;
  const fullControl = controllers.map((ctrl) =>
    fullAccessControlState(snapshot, ctrl.controller_key)
  );
  const pausedLabel = dt('featureUi.desktopAccess.status.controlPaused', 'Control paused');
  // A legacy user's session may belong to a different account and must still be revocable.
  const hasAnythingToRevoke =
    deviceSnapshot !== null &&
    (deviceSnapshot.helperError !== null ||
      hasRevocableAccess(deviceSnapshot) ||
      Object.values(deviceSnapshot.accounts).some(hasRevocableAccess));
  const revokeAllLabel = supportsMultiAccount
    ? dt('featureUi.desktopAccess.settings.revokeAllAccounts', 'Revoke Access for All Accounts')
    : dt('featureUi.desktopAccess.settings.revokeAll', 'Revoke All Access');

  const statusPill: StatusPillInfo = !available
    ? {
        label: dt(
          'featureUi.desktopAccess.settings.statusUnavailable',
          'Not available on this Mac'
        ),
        tone: 'neutral',
      }
    : fullControl.includes('active')
      ? {
          label: dt('featureUi.desktopAccess.status.fullAccessActive', 'Full Access active'),
          tone: 'active',
        }
      : fullControl.includes('paused') && !hasActiveControlAuthority(snapshot)
        ? { label: pausedLabel, tone: 'waiting' }
        : bridgeActive
          ? {
              label: dt('featureUi.desktopAccess.settings.statusActive', 'Active'),
              tone: hasAnyFullConsent && !guiReady ? 'waiting' : 'active',
            }
          : {
              label: dt('featureUi.desktopAccess.settings.statusStopped', 'Stopped'),
              tone: 'neutral',
            };

  const runAction = async (key: string, fn: () => Promise<DesktopAccessSnapshot | null>) => {
    setBusyKey(key);
    setActionError(null);
    try {
      const next = await fn();
      if (next) applySnapshot(next);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setBusyKey(null);
    }
  };

  const resumeControl = (ctrl: DesktopAccessControllerConfig, primaryName: string) => {
    if (!accountKey) return;
    const controllerKey = ctrl.controller_key;
    const review = () => {
      if (!mounted.current) return;
      setModalRequest({
        agentUserId: ctrl.user_id,
        agentName: primaryName,
        resumeControllerKey: controllerKey,
      });
    };
    void runAction(`resume:${controllerKey}`, async () => {
      await requireOwnedPairedController(mx, snapshot, ctrl);
      if (!hasSharedFullAccessCapabilities(snapshot?.status?.config)) {
        review();
        return null;
      }
      const result = await updateDesktopAccessLimits(
        {
          controllerKey,
          mode: 'full',
          resumeOnly: true,
        },
        accountKey
      );
      if (!result.ok && result.code === FULL_ACCESS_REVIEW_REQUIRED) {
        review();
        return null;
      }
      return unwrapDesktopResult(result);
    });
  };

  const lastError = deviceSnapshot?.helperError ?? snapshot?.status?.bridge.last_error ?? null;
  const pairing = snapshot?.status?.pairing;
  const displayError = actionError ?? loadError;

  return (
    <SettingsPageFrame
      title={dt('featureUi.desktopAccess.settings.title', 'This Mac')}
      requestClose={requestClose}
    >
      <SettingsSection>
        <SettingTile
          focusId="thisMacAccess"
          title={dt('featureUi.desktopAccess.settings.statusTitle', 'Mac Computer Access')}
          description={
            available
              ? supportsMultiAccount
                ? dt(
                    'featureUi.desktopAccess.settings.statusDescriptionForAccount',
                    'Computer access for your current Matrix account ({{userId}}).',
                    { userId: mx.getUserId() ?? '' }
                  )
                : dt(
                    'featureUi.desktopAccess.settings.statusDescription',
                    'Control which MindRoom agents can see and control this Mac.'
                  )
              : (deviceSnapshot?.helperError ??
                dt(
                  'featureUi.desktopAccess.settings.unavailableDescription',
                  'Mac Computer Access requires MindRoom Chat for Mac on Apple Silicon.'
                ))
          }
          after={
            <span className={classNames(css.StatusPill, css.StatusPillTone[statusPill.tone])}>
              <span className={classNames(css.StatusDot, css.StatusDotTone[statusPill.tone])} />
              <Text as="span" size="T200">
                {statusPill.label}
              </Text>
            </span>
          }
        >
          {displayError && (
            <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
              {displayError}
            </Text>
          )}
        </SettingTile>
        {available && (
          <SettingTile
            focusId="thisMacRevokeAll"
            title={revokeAllLabel}
            description={
              supportsMultiAccount
                ? dt(
                    'featureUi.desktopAccess.settings.revokeAllAccountsDescription',
                    'Disconnect all paired agents on every account and immediately stop computer access on this Mac.'
                  )
                : dt(
                    'featureUi.desktopAccess.settings.revokeAllDescription',
                    'Disconnect all paired agents and immediately stop computer access on this Mac.'
                  )
            }
            after={
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Critical"
                fill="Soft"
                disabled={!hasAnythingToRevoke || busyKey !== null}
                before={busyKey === 'revokeAll' ? <Spinner size="100" /> : undefined}
                onClick={() =>
                  void runAction('revokeAll', async () =>
                    unwrapDesktopResult(await requireDesktopAccess().revokeAll())
                  )
                }
              >
                <Text size="B300">{revokeAllLabel}</Text>
              </Button>
            }
          />
        )}
      </SettingsSection>

      {available && (
        <>
          <SettingsSection
            title={dt('featureUi.desktopAccess.settings.pairedAgentsTitle', 'Paired agents')}
          >
            {controllers.length === 0 ? (
              <SettingTile
                title={dt(
                  'featureUi.desktopAccess.settings.noPairedAgentsTitle',
                  'No agents paired yet'
                )}
                description={dt(
                  'featureUi.desktopAccess.settings.noPairedAgentsDescription',
                  'Open a room with an agent and choose Give Mac Access to connect it.'
                )}
              />
            ) : (
              controllers.map((ctrl, index) => {
                const names =
                  ctrl.allowed_agent_names.length > 0
                    ? ctrl.allowed_agent_names
                    : [extractAgentName(ctrl.user_id)];
                const primaryName = names[0] ?? extractAgentName(ctrl.user_id);
                const full = isControllerFullAccess(snapshot, ctrl.controller_key);
                const control = fullControl[index];
                const resumeKey = `resume:${ctrl.controller_key}`;
                const disconnectKey = `disconnect:${ctrl.controller_key}`;
                return (
                  <SettingTile
                    key={ctrl.controller_key}
                    title={names.join(', ')}
                    description={
                      !full && controllerNeedsReconnectForFullAccess(ctrl)
                        ? dt(
                            'featureUi.desktopAccess.settings.legacyPairingDescription',
                            '{{userId}} · Reconnect in Manage to enable Full Access',
                            { userId: ctrl.user_id }
                          )
                        : ctrl.user_id
                    }
                    after={
                      <Box alignItems="Center" gap="200" wrap="Wrap">
                        <span
                          className={classNames(
                            css.StatusPill,
                            css.StatusPillTone[
                              control === 'active'
                                ? 'active'
                                : control === 'paused'
                                  ? 'waiting'
                                  : 'neutral'
                            ]
                          )}
                        >
                          <Text as="span" size="T200">
                            {control === 'paused'
                              ? pausedLabel
                              : full
                                ? dt('featureUi.desktopAccess.status.fullAccess', 'Full Access')
                                : dt('featureUi.desktopAccess.status.restricted', 'Restricted')}
                          </Text>
                        </span>
                        {control === 'paused' && (
                          <Button
                            type="button"
                            aria-label={dt(
                              'featureUi.desktopAccess.actions.resumeControlForAgent',
                              'Resume Control for {{agent}}',
                              { agent: primaryName }
                            )}
                            size="300"
                            radii="300"
                            variant="Primary"
                            fill="Soft"
                            disabled={busyKey !== null}
                            before={busyKey === resumeKey ? <Spinner size="100" /> : undefined}
                            onClick={() => resumeControl(ctrl, primaryName)}
                          >
                            <Text size="B300">
                              {dt(
                                'featureUi.desktopAccess.actions.resumeControl',
                                'Resume Control'
                              )}
                            </Text>
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="300"
                          radii="300"
                          variant="Secondary"
                          fill="Soft"
                          disabled={busyKey !== null}
                          onClick={() =>
                            setModalRequest({ agentUserId: ctrl.user_id, agentName: primaryName })
                          }
                        >
                          <Text size="B300">
                            {dt('featureUi.desktopAccess.settings.manage', 'Manage')}
                          </Text>
                        </Button>
                        <Button
                          type="button"
                          size="300"
                          radii="300"
                          variant="Critical"
                          fill="None"
                          disabled={busyKey !== null}
                          before={busyKey === disconnectKey ? <Spinner size="100" /> : undefined}
                          onClick={() =>
                            void runAction(disconnectKey, () =>
                              disconnectAgentFromThisMac(
                                mx,
                                ctrl.controller_key,
                                ctrl.user_id,
                                primaryName
                              )
                            )
                          }
                        >
                          <Text size="B300">
                            {dt('featureUi.desktopAccess.actions.disconnect', 'Disconnect')}
                          </Text>
                        </Button>
                      </Box>
                    }
                  />
                );
              })
            )}
          </SettingsSection>

          {deviceSnapshot && accountKey && (
            <BrowserControlSection
              accountKey={accountKey}
              snapshot={snapshot}
              supportsMultiAccount={supportsMultiAccount}
              disabled={busyKey !== null}
              onSnapshot={applySnapshot}
            />
          )}

          {otherAccounts.length > 0 && (
            <SettingsSection
              title={dt(
                'featureUi.desktopAccess.settings.otherAccounts',
                'Other accounts on this Mac'
              )}
            >
              {otherAccounts.map((account) => {
                const { accountKey: otherKey, homeserver, userId, status } = account;
                const revokeKey = `revoke:${otherKey}`;
                const agents =
                  status?.config.controllers.flatMap((ctrl) =>
                    ctrl.allowed_agent_names.length > 0
                      ? ctrl.allowed_agent_names
                      : [extractAgentName(ctrl.user_id)]
                  ) ?? [];
                const connection =
                  status?.bridge.state === 'control' || status?.bridge.state === 'observe_only'
                    ? dt('featureUi.desktopAccess.settings.statusActive', 'Active')
                    : dt('featureUi.desktopAccess.settings.statusStopped', 'Stopped');
                const connectionSummary = [
                  dt(
                    'featureUi.desktopAccess.settings.otherAccountConnection',
                    'Computer access: {{connection}}',
                    { connection }
                  ),
                ];
                if (status?.pairing.session_state === 'ready') {
                  connectionSummary.push(
                    dt('featureUi.desktopAccess.settings.otherAccountSignedIn', 'Signed in')
                  );
                }
                if (status?.browser?.extension === 'connected') {
                  connectionSummary.push(
                    dt(
                      'featureUi.desktopAccess.settings.otherAccountBrowserConnected',
                      'Browser connected'
                    )
                  );
                }
                return (
                  <SettingTile
                    key={otherKey}
                    title={userId}
                    description={homeserver}
                    after={
                      <Button
                        type="button"
                        size="300"
                        radii="300"
                        variant="Critical"
                        fill="None"
                        aria-label={dt(
                          'featureUi.desktopAccess.settings.revokeAccessForAccount',
                          'Revoke access for {{userId}} ({{homeserver}})',
                          { userId, homeserver }
                        )}
                        disabled={busyKey !== null || !hasRevocableAccess(account)}
                        before={busyKey === revokeKey ? <Spinner size="100" /> : undefined}
                        onClick={() =>
                          void runAction(revokeKey, async () =>
                            unwrapDesktopResult(
                              await requireDesktopAccess().revokeAccount(otherKey)
                            )
                          )
                        }
                      >
                        <Text size="B300">
                          {dt('featureUi.desktopAccess.settings.revokeAccount', 'Revoke Access')}
                        </Text>
                      </Button>
                    }
                  >
                    <Text size="T200" priority="300">
                      {connectionSummary.join(' · ')}
                    </Text>
                    <Text size="T200" priority="300">
                      {agents.length > 0
                        ? dt(
                            'featureUi.desktopAccess.settings.otherAccountAgents',
                            'Paired agents: {{agents}}',
                            { agents: [...new Set(agents)].join(', ') }
                          )
                        : dt(
                            'featureUi.desktopAccess.settings.noPairedAgentsTitle',
                            'No agents paired yet'
                          )}
                    </Text>
                  </SettingTile>
                );
              })}
            </SettingsSection>
          )}

          {supportsMultiAccount && (
            <SettingsSection
              title={dt(
                'featureUi.desktopAccess.settings.extensionOnThisMac',
                'Browser extension on this Mac'
              )}
            >
              <ExtensionSetupTile
                browserExtension={deviceSnapshot.browserExtension}
                deviceWide
                disabled={busyKey !== null}
              />
            </SettingsSection>
          )}

          {deviceSnapshot && (
            <SettingsSection
              title={
                supportsMultiAccount
                  ? dt(
                      'featureUi.desktopAccess.settings.devicePermissionsTitle',
                      'Device-wide macOS Permissions'
                    )
                  : dt('featureUi.desktopAccess.settings.permissionsTitle', 'macOS Permissions')
              }
            >
              <PermissionsRow
                snapshot={deviceSnapshot}
                showWhenAllGranted
                onSnapshot={applySnapshot}
              />
            </SettingsSection>
          )}

          {accountKey && handles.length > 0 && (
            <SettingsSection
              title={dt(
                'featureUi.desktopAccess.settings.runningShellTitle',
                'Running shell commands'
              )}
            >
              {handles.map((handle) => {
                const killKey = `kill:${handle.handle}`;
                return (
                  <SettingTile
                    key={handle.handle}
                    title={
                      <span
                        dir="ltr"
                        className={classNames(css.MonospaceText, css.ShellIsolatedText)}
                      >
                        <ShellTokenizedText value={handle.command} />
                      </span>
                    }
                    description={`${handle.state} (${handle.handle})`}
                    after={
                      <Button
                        type="button"
                        size="300"
                        radii="300"
                        variant="Critical"
                        fill="Soft"
                        disabled={busyKey !== null}
                        before={busyKey === killKey ? <Spinner size="100" /> : undefined}
                        onClick={() =>
                          void runAction(killKey, async () =>
                            unwrapDesktopResult(
                              await requireDesktopAccess().killShellHandle(
                                handle.handle,
                                accountKey
                              )
                            )
                          )
                        }
                      >
                        <Text size="B300">
                          {dt('featureUi.desktopAccess.settings.stopCommand', 'Stop')}
                        </Text>
                      </Button>
                    }
                  />
                );
              })}
            </SettingsSection>
          )}

          <AdvancedFold>
            <SettingsSection>
              <SettingTile
                title={dt('featureUi.desktopAccess.settings.helperVersion', 'Helper version')}
                description={
                  snapshot?.status?.helper.version ??
                  dt('featureUi.desktopAccess.settings.unknown', 'Unknown')
                }
              />
              <SettingTile
                title={dt('featureUi.desktopAccess.settings.bridgeState', 'Bridge state')}
                description={bridgeState}
              />
              <SettingTile
                title={dt('featureUi.desktopAccess.settings.savedSession', 'Saved Matrix session')}
                description={
                  pairing?.user_id ??
                  dt('featureUi.desktopAccess.settings.notSignedIn', 'Not signed in')
                }
              >
                {pairing?.device_id && (
                  <Text size="T200" priority="300" className={css.MonospaceText}>
                    {pairing.device_id}
                  </Text>
                )}
              </SettingTile>
              {lastError && (
                <SettingTile
                  title={dt('featureUi.desktopAccess.settings.lastError', 'Last error')}
                  description={lastError}
                />
              )}
            </SettingsSection>
          </AdvancedFold>
        </>
      )}
    </SettingsPageFrame>
  );
}
