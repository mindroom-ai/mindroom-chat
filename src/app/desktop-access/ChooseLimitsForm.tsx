import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import classNames from 'classnames';
import { Box, Switch, Text } from 'folds';
import {
  hasSharedFullAccessCapabilities,
  PRIMARY_SCREEN,
  type ScopedDesktopAccess,
} from '../lib/desktopAccessStatus';
import type { DesktopAccessMode, InstalledMacApp } from '../lib/desktopBridge';
import { resolveSharedDesktopCapabilities } from '../lib/desktopSharedCapabilities';
import { errorMessage } from '../lib/errorMessage';
import { desktopBridge } from '../lib/nativeShell';
import { SheetRow } from '../ui/DialogChrome.css';
import { SectionLabel } from '../ui/kit/PropertyList';
import { LimitsResources } from './LimitsResources';
import { MacAccessChoices } from './MacAccessChoices';
import {
  MacAccessButton,
  MacAccessNotice,
  MacAccessPanel,
  MacAccessProgress,
} from './MacAccessPanel';
import {
  requireDesktopAccess,
  unwrapDesktopResult,
  type DesktopAccessLimits,
} from './desktopAccessController';
import { fullAccessDisclosure, isControllerFullAccess, useDesktopT } from './desktopAccessHelpers';
import * as css from './desktopAccess.css';

type GuiControlChoice = 'observe' | '15m' | '1h' | 'full';
type ShellApprovalChoice = 'ask' | '15m' | '1h' | 'until_revoked';

export type ChooseLimitsResult = {
  mode: DesktopAccessMode;
  limits: DesktopAccessLimits;
};

type ChooseLimitsFormProps = {
  agentName: string;
  intro?: ReactNode;
  snapshot: ScopedDesktopAccess | null;
  controllerKey?: string;
  reviewingResume?: boolean;
  busy?: boolean;
  saveDisabled?: boolean;
  error?: string | null;
  needsReconnectForFull?: boolean;
  progressText?: string | null;
  submitLabel?: string;
  onOpenBrowserSettings?: () => void;
  onRetry?: () => void;
  onSave: (result: ChooseLimitsResult) => void;
  onCancel: () => void;
};

const FIFTEEN_MINUTES = 900;
const ONE_HOUR = 3600;

const initialGuiChoice = (
  snapshot: ScopedDesktopAccess | null,
  reviewingResume: boolean,
  controllerKey?: string
): GuiControlChoice => {
  if (!controllerKey) return 'observe';
  const config = snapshot?.status?.config;
  if (
    !reviewingResume &&
    config?.state === 'ready' &&
    config.enabled &&
    config.allowed_app_ids.length === 0
  ) {
    return 'observe';
  }
  if (isControllerFullAccess(snapshot, controllerKey)) return 'full';
  const auth = snapshot?.status?.authority.controllers[controllerKey];
  if (auth?.control_available && auth.lease_remaining_seconds > 1200) return '1h';
  if (auth?.control_available && auth.lease_remaining_seconds > 0) return '15m';
  return 'observe';
};

const initialShellApproval = (
  snapshot: ScopedDesktopAccess | null,
  controllerKey?: string
): ShellApprovalChoice => {
  if (!controllerKey) return 'ask';
  if (isControllerFullAccess(snapshot, controllerKey)) return 'until_revoked';
  const shellCtrl = snapshot?.status?.shell.controllers[controllerKey];
  if (shellCtrl?.auto_approve_until_revoked) return 'until_revoked';
  if ((shellCtrl?.auto_approve_remaining_seconds ?? 0) > 1200) return '1h';
  if ((shellCtrl?.auto_approve_remaining_seconds ?? 0) > 0) return '15m';
  return 'ask';
};

const buildResult = (
  guiChoice: GuiControlChoice,
  shellApproval: ShellApprovalChoice,
  limits: { allowedAppIds: string[]; fileRoots: string[]; shellEnabled: boolean }
): ChooseLimitsResult => {
  const controlDurationSeconds =
    guiChoice === '15m' ? FIFTEEN_MINUTES : guiChoice === '1h' ? ONE_HOUR : undefined;
  const shellAutoApproveSeconds =
    shellApproval === '15m' ? FIFTEEN_MINUTES : shellApproval === '1h' ? ONE_HOUR : undefined;
  return {
    mode: guiChoice === 'full' ? 'full' : 'restricted',
    limits: {
      ...limits,
      ...(controlDurationSeconds !== undefined ? { controlDurationSeconds } : {}),
      ...(shellAutoApproveSeconds !== undefined ? { shellAutoApproveSeconds } : {}),
      ...(shellApproval === 'until_revoked' ? { shellAutoApproveUntilRevoked: true } : {}),
    },
  };
};

/** Per-agent control/shell approval limits and apps, folders & shell shared by the account. */
export function ChooseLimitsForm({
  agentName,
  intro,
  snapshot,
  controllerKey,
  reviewingResume = false,
  busy = false,
  saveDisabled = false,
  error = null,
  needsReconnectForFull,
  progressText,
  submitLabel,
  onOpenBrowserSettings,
  onRetry,
  onSave,
  onCancel,
}: ChooseLimitsFormProps) {
  const dt = useDesktopT();
  const fullScreenLabelId = useId();
  const shellEnabledLabelId = useId();
  const browserSettingsNoteId = useId();
  const config = snapshot?.status?.config;
  const savedApps = config?.allowed_app_ids ?? [];

  const [draftGuiChoice, setGuiChoice] = useState<GuiControlChoice>(() =>
    initialGuiChoice(snapshot, reviewingResume, controllerKey)
  );
  const [draftShellApproval, setShellApproval] = useState<ShellApprovalChoice>(() =>
    initialShellApproval(snapshot, controllerKey)
  );
  const [draftShellEnabled, setShellEnabled] = useState<boolean>(
    () => snapshot?.status?.config.shell_enabled ?? true
  );
  const [draftFullScreen, setFullScreen] = useState<boolean>(() =>
    savedApps.length > 0
      ? savedApps.includes(PRIMARY_SCREEN)
      : config?.state !== 'ready' || !config.enabled
  );
  const fullAccess = draftGuiChoice === 'full';
  const enablesSharedCapabilities = fullAccess && !hasSharedFullAccessCapabilities(config);
  // Resolve the restricted settings before overlaying Full Access. Only these settings
  // can support a timed GUI choice, even when the Full Access preview shows all apps.
  const restricted = resolveSharedDesktopCapabilities(
    config,
    {
      mode: 'restricted',
      controllerKey,
      shellEnabled: draftShellEnabled,
      fullScreen: draftFullScreen,
    },
    Object.keys(snapshot?.consent ?? {})
  );
  const sharedCapabilitiesLocked = restricted.locked;
  const shellEnabled = fullAccess || restricted.shellEnabled;
  const fullScreen = fullAccess || restricted.fullScreen;
  const shellApproval = fullAccess ? 'until_revoked' : shellEnabled ? draftShellApproval : 'ask';
  const [selectedAppIds, setSelectedAppIds] = useState<string[]>(() =>
    savedApps.filter((id) => id !== PRIMARY_SCREEN)
  );
  const hasRestrictedGui = restricted.fullScreen || selectedAppIds.length > 0;
  const guiChoice = fullAccess || hasRestrictedGui ? draftGuiChoice : 'observe';
  const allowedAppIds = fullScreen ? [PRIMARY_SCREEN, ...selectedAppIds] : selectedAppIds;
  const [fileRoots, setFileRoots] = useState<string[]>(() => [
    ...(snapshot?.status?.config.file_roots ?? []),
  ]);
  const [installedApps, setInstalledApps] = useState<InstalledMacApp[]>([]);
  const [loadingApps, setLoadingApps] = useState(true);
  const [pickerError, setPickerError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const access = desktopBridge()?.desktopAccess;
    if (!access) {
      setLoadingApps(false);
      return undefined;
    }
    void access
      .listInstalledApps()
      .then((res) => {
        if (active) setInstalledApps(unwrapDesktopResult(res));
      })
      .catch((cause) => {
        if (active) setPickerError(errorMessage(cause));
      })
      .finally(() => {
        if (active) setLoadingApps(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const appEntries = useMemo<InstalledMacApp[]>(() => {
    const known = new Set(installedApps.map((app) => app.bundleId));
    const extras = selectedAppIds
      .filter((id) => !known.has(id))
      .map((bundleId) => ({ bundleId, name: bundleId, path: '' }));
    return [...installedApps, ...extras];
  }, [installedApps, selectedAppIds]);

  const handleShellApprovalChange = (next: ShellApprovalChoice) => {
    if (fullAccess) {
      if (next === 'until_revoked') return;
      setGuiChoice('observe');
      if (!restricted.shellEnabled) setShellEnabled(true);
    }
    setShellApproval(next);
  };

  const handleShellEnabledChange = (next: boolean) => {
    setShellEnabled(next);
    if (fullAccess) setGuiChoice('observe');
  };

  const handleFullScreenChange = (next: boolean) => {
    setFullScreen(next);
    if (fullAccess || (!next && selectedAppIds.length === 0)) setGuiChoice('observe');
  };

  const toggleApp = (bundleId: string) => {
    const next = selectedAppIds.includes(bundleId)
      ? selectedAppIds.filter((id) => id !== bundleId)
      : [...selectedAppIds, bundleId];
    setSelectedAppIds(next);
    if (!restricted.fullScreen && next.length === 0) setGuiChoice('observe');
  };

  const addFolder = async () => {
    setPickerError(null);
    try {
      const picked = unwrapDesktopResult(await requireDesktopAccess().pickFolder());
      if (picked) setFileRoots((prev) => (prev.includes(picked) ? prev : [...prev, picked]));
    } catch (cause) {
      setPickerError(errorMessage(cause));
    }
  };

  const guiOptions: Array<{ value: GuiControlChoice; label: string }> = [
    { value: 'observe', label: dt('featureUi.desktopAccess.limits.guiObserve', 'Observe only') },
    {
      value: '15m',
      label: dt('featureUi.desktopAccess.limits.gui15m', 'Allow control for 15 min'),
    },
    {
      value: '1h',
      label: dt('featureUi.desktopAccess.limits.gui1h', 'Allow control for 1 hour'),
    },
    {
      value: 'full',
      label: dt('featureUi.desktopAccess.limits.guiFull', 'Full Access until revoked'),
    },
  ];

  const shellApprovalOptions: Array<{ value: ShellApprovalChoice; label: string }> = [
    {
      value: 'ask',
      label: dt('featureUi.desktopAccess.limits.shellAsk', 'Ask before each command'),
    },
    {
      value: '15m',
      label: dt('featureUi.desktopAccess.limits.shell15m', 'Auto-approve for 15 min'),
    },
    {
      value: '1h',
      label: dt('featureUi.desktopAccess.limits.shell1h', 'Auto-approve for 1 hour'),
    },
    {
      value: 'until_revoked',
      label: dt('featureUi.desktopAccess.limits.shellUntilRevoked', 'Auto-approve until revoked'),
    },
  ];

  const hasCapability = allowedAppIds.length > 0 || fileRoots.length > 0 || shellEnabled;
  const reconnectForFull = fullAccess && needsReconnectForFull;
  const saveLabel = reconnectForFull
    ? dt('featureUi.desktopAccess.actions.reconnectForFull', 'Reconnect for Full Access')
    : (submitLabel ??
      (fullAccess
        ? dt('featureUi.desktopAccess.actions.allowFullAccess', 'Allow Full Access')
        : dt('featureUi.desktopAccess.limits.save', 'Allow with limits')));
  const guiLabel = dt('featureUi.desktopAccess.limits.guiLabel', 'Screen & input control');
  const shellLabel = dt('featureUi.desktopAccess.limits.shellApprovalLabel', 'Shell approval');

  return (
    <MacAccessPanel
      feedback={
        <>
          <MacAccessProgress>{progressText}</MacAccessProgress>
          {error && <MacAccessNotice tone="critical">{error}</MacAccessNotice>}
          {pickerError && <MacAccessNotice tone="critical">{pickerError}</MacAccessNotice>}
          {!hasCapability && (
            <Text size="T200" priority="300">
              {dt(
                'featureUi.desktopAccess.limits.needCapability',
                'Enable full screen, at least one app, a folder, or shell commands.'
              )}
            </Text>
          )}
        </>
      }
      footer={
        <>
          <MacAccessButton
            tone="primary"
            disabled={busy || saveDisabled || !hasCapability}
            pending={busy}
            onClick={() =>
              onSave(
                buildResult(guiChoice, shellApproval, { allowedAppIds, fileRoots, shellEnabled })
              )
            }
          >
            {saveLabel}
          </MacAccessButton>
          {onRetry && (
            <MacAccessButton disabled={busy} onClick={onRetry}>
              {dt('featureUi.desktopAccess.actions.tryAgain', 'Try again')}
            </MacAccessButton>
          )}
          <MacAccessButton fill="None" disabled={busy} onClick={onCancel}>
            {dt('featureUi.desktopAccess.actions.cancel', 'Cancel')}
          </MacAccessButton>
        </>
      }
    >
      {intro}
      <section className={css.LimitsSection} data-testid="limits-per-agent-section">
        <SectionLabel>
          {dt('featureUi.desktopAccess.limits.perAgentHeading', 'Per-agent limits')}
        </SectionLabel>
        <Box direction="Column" gap="200">
          <Text size="T300">{guiLabel}</Text>
          <MacAccessChoices
            label={guiLabel}
            value={guiChoice}
            options={
              hasRestrictedGui
                ? guiOptions
                : guiOptions.filter(({ value }) => value === 'observe' || value === 'full')
            }
            disabled={busy}
            onChange={setGuiChoice}
          />
          {fullAccess && (
            <>
              {reconnectForFull && (
                <Text size="T200" priority="300">
                  {dt(
                    'featureUi.desktopAccess.limits.fullReconnectNote',
                    'This connection needs a one-time reconnect before enabling persistent Full Access (full-screen control and auto-approved shell until revoked).'
                  )}
                </Text>
              )}
              <Text size="T200" priority="300">
                {fullAccessDisclosure(dt, agentName)}
              </Text>
            </>
          )}
        </Box>
        <Box direction="Column" gap="200">
          <Text size="T300">{shellLabel}</Text>
          <MacAccessChoices
            label={shellLabel}
            value={shellApproval}
            options={shellApprovalOptions}
            disabled={busy || (sharedCapabilitiesLocked ? !restricted.shellEnabled : !shellEnabled)}
            onChange={handleShellApprovalChange}
          />
          {!shellEnabled && (
            <Text size="T200" priority="300">
              {dt(
                'featureUi.desktopAccess.limits.shellDisabledHint',
                'Turn on "Allow shell commands on this Mac" below to configure shell approval.'
              )}
            </Text>
          )}
        </Box>
      </section>

      <section className={css.LimitsSection}>
        <SectionLabel>
          {dt('featureUi.desktopAccess.browserControl.sectionTitle', 'Browser Control')}
        </SectionLabel>
        <div className={css.Row}>
          <Box direction="Column" gap="100" className={css.RowText}>
            {config?.state === 'ready' && (
              <Text size="T300">
                {snapshot?.status?.browser?.configured
                  ? dt('featureUi.desktopAccess.browserControl.limitsOn', 'On for this account')
                  : dt('featureUi.desktopAccess.browserControl.limitsOff', 'Off for this account')}
              </Text>
            )}
            <Text id={browserSettingsNoteId} size="T200" priority="300">
              {onOpenBrowserSettings
                ? dt(
                    'featureUi.desktopAccess.browserControl.limitsOpenNote',
                    'Opening Settings closes this dialog without saving limits.'
                  )
                : dt(
                    'featureUi.desktopAccess.browserControl.limitsSetupNote',
                    'After pairing, manage browser control in Settings → This Mac.'
                  )}
            </Text>
          </Box>
          {onOpenBrowserSettings && (
            <MacAccessButton
              size="sm"
              disabled={busy}
              aria-describedby={browserSettingsNoteId}
              onClick={onOpenBrowserSettings}
            >
              {dt('featureUi.desktopAccess.browserControl.limitsOpenSettings', 'Open Settings')}
            </MacAccessButton>
          )}
        </div>
      </section>

      <section className={css.LimitsSection} data-testid="limits-shared-section">
        <SectionLabel>
          {dt(
            'featureUi.desktopAccess.limits.accountSharedHeading',
            'Shared apps, folders & shell (applies to all paired agents for this account)'
          )}
        </SectionLabel>
        {(enablesSharedCapabilities || sharedCapabilitiesLocked) && (
          <Text size="T200" priority="300">
            {enablesSharedCapabilities
              ? dt(
                  'featureUi.desktopAccess.limits.accountSharedFullAccessEnables',
                  'Saving Full Access turns on shell commands and full-screen access for all paired agents for this account.'
                )
              : dt(
                  'featureUi.desktopAccess.limits.sharedFullAccessLock',
                  'Shell and full-screen settings stay unchanged because another paired agent has Full Access. You can still set control and shell approval for this agent.'
                )}
          </Text>
        )}
        <div>
          <div className={classNames(css.Row, SheetRow)}>
            <Text id={shellEnabledLabelId} size="T300" className={css.RowText}>
              {dt(
                'featureUi.desktopAccess.limits.allowShellOnMac',
                'Allow shell commands on this Mac'
              )}
            </Text>
            <Switch
              variant="Primary"
              aria-labelledby={shellEnabledLabelId}
              value={shellEnabled}
              disabled={busy || sharedCapabilitiesLocked}
              onChange={handleShellEnabledChange}
            />
          </div>
          <div className={classNames(css.Row, SheetRow)}>
            <Text id={fullScreenLabelId} size="T300" className={css.RowText}>
              {dt('featureUi.desktopAccess.limits.fullScreen', 'Full screen (primary-screen)')}
            </Text>
            <Switch
              variant="Primary"
              aria-labelledby={fullScreenLabelId}
              value={fullScreen}
              disabled={busy || sharedCapabilitiesLocked}
              onChange={handleFullScreenChange}
            />
          </div>
        </div>
        <LimitsResources
          {...{
            busy,
            fullAccess,
            loadingApps,
            appEntries,
            selectedAppIds,
            fileRoots,
            toggleApp,
            addFolder,
          }}
          onRemoveFolder={(folder) =>
            setFileRoots((prev) => prev.filter((item) => item !== folder))
          }
        />
      </section>
    </MacAccessPanel>
  );
}
