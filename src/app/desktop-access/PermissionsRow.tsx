import { useId, useState, type ReactNode } from 'react';
import classNames from 'classnames';
import { Box, Icon, Icons, Text, color } from 'folds';
import type { DesktopAccessSnapshot } from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { SheetRow, SheetRowActionIdle } from '../ui/DialogChrome.css';
import { SectionLabel } from '../ui/kit/PropertyList';
import { requireDesktopAccess, unwrapDesktopResult } from './desktopAccessController';
import { useDesktopT } from './desktopAccessHelpers';
import { MacAccessButton } from './MacAccessPanel';
import * as css from './desktopAccess.css';

type PermissionsRowProps = {
  snapshot: Pick<DesktopAccessSnapshot, 'helperRunning' | 'permissions' | 'relaunchRequired'>;
  /** The caller scopes the GUI policy and knows whether setup has finished. */
  offerDirectCapture: boolean;
  /** Settings shows every live permission with its explanation. */
  showGranted?: boolean;
  /** Manage shows both macOS permissions as a compact group. */
  compact?: boolean;
};

function PermissionItem({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className={classNames(css.Row, SheetRow)}>
      <Box direction="Column" gap="100" className={css.RowText}>
        <Text size="T300" style={{ fontWeight: 600 }}>
          {title}
        </Text>
        {children}
      </Box>
      {action}
    </div>
  );
}

/** Zero-nag macOS Accessibility and Screen Recording permission controls. */
export function PermissionsRow({
  snapshot,
  offerDirectCapture,
  showGranted = false,
  compact = false,
}: PermissionsRowProps) {
  const dt = useDesktopT();
  const [busyAction, setBusyAction] = useState<'accessibility' | 'screen_recording' | 'relaunch'>();
  const [error, setError] = useState<string | null>(null);

  const accessibilityGranted = snapshot.permissions.accessibility === 'granted';
  const screenRecordingGranted =
    snapshot.permissions.screen_recording === 'granted' && !snapshot.relaunchRequired;
  const allGranted = accessibilityGranted && screenRecordingGranted;
  const showDirectCapture = allGranted && snapshot.helperRunning && offerDirectCapture;
  const showAll = showGranted || compact;
  if (!showAll && allGranted && !showDirectCapture) return null;

  const requestPermission = async (permission: 'accessibility' | 'screen_recording') => {
    setBusyAction(permission);
    setError(null);
    try {
      unwrapDesktopResult(await requireDesktopAccess().requestPermission(permission));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusyAction(undefined);
    }
  };

  const relaunchApp = async () => {
    setBusyAction('relaunch');
    setError(null);
    try {
      unwrapDesktopResult(await requireDesktopAccess().relaunch());
    } catch (cause) {
      setError(errorMessage(cause));
      setBusyAction(undefined);
    }
  };

  const allowedLabel = dt('featureUi.desktopAccess.permissions.allowed', 'Allowed');
  const allowed = (
    <Text size="T200" className={css.Allowed}>
      <Icon size={compact ? '100' : '50'} src={Icons.Check} aria-hidden />
      {compact ? <span className="visually-hidden">{allowedLabel}</span> : allowedLabel}
    </Text>
  );
  const permissions = (
    <>
      {(showAll || !accessibilityGranted) && (
        <PermissionItem
          title={dt('featureUi.desktopAccess.permissions.accessibility', 'Accessibility')}
          action={
            accessibilityGranted ? (
              allowed
            ) : (
              <MacAccessButton
                size="sm"
                className={SheetRowActionIdle}
                disabled={busyAction !== undefined}
                pending={busyAction === 'accessibility'}
                onClick={() => void requestPermission('accessibility')}
              >
                {dt(
                  'featureUi.desktopAccess.permissions.allowAccessibility',
                  'Allow Accessibility'
                )}
              </MacAccessButton>
            )
          }
        >
          {(!compact || !accessibilityGranted) && (
            <Text size="T200" priority="300">
              {accessibilityGranted
                ? dt(
                    'featureUi.desktopAccess.permissions.accessibilityGrantedHint',
                    'Keyboard and mouse control allowed.'
                  )
                : dt(
                    'featureUi.desktopAccess.permissions.accessibilityMissingHint',
                    'Allows keyboard and mouse control. Updates automatically once enabled.'
                  )}
            </Text>
          )}
        </PermissionItem>
      )}
      {(showAll || !screenRecordingGranted) && (
        <PermissionItem
          title={dt('featureUi.desktopAccess.permissions.screenRecording', 'Screen Recording')}
          action={
            screenRecordingGranted ? (
              allowed
            ) : snapshot.relaunchRequired ? (
              <MacAccessButton
                size="sm"
                tone="primary"
                fill="Soft"
                disabled={busyAction !== undefined}
                pending={busyAction === 'relaunch'}
                onClick={() => void relaunchApp()}
              >
                {dt(
                  'featureUi.desktopAccess.permissions.relaunchToActivate',
                  'Relaunch to activate screen control'
                )}
              </MacAccessButton>
            ) : (
              <MacAccessButton
                size="sm"
                className={SheetRowActionIdle}
                disabled={busyAction !== undefined}
                pending={busyAction === 'screen_recording'}
                onClick={() => void requestPermission('screen_recording')}
              >
                {dt(
                  'featureUi.desktopAccess.permissions.allowScreenRecording',
                  'Allow Screen Recording'
                )}
              </MacAccessButton>
            )
          }
        >
          {(!compact || !screenRecordingGranted) && (
            <Text size="T200" priority="300">
              {screenRecordingGranted
                ? dt(
                    'featureUi.desktopAccess.permissions.screenRecordingGrantedHint',
                    'Enabled in macOS.'
                  )
                : snapshot.relaunchRequired
                  ? dt(
                      'featureUi.desktopAccess.permissions.screenRecordingRelaunchHint',
                      'Relaunch MindRoom Chat once so macOS activates Screen Recording.'
                    )
                  : dt(
                      'featureUi.desktopAccess.permissions.screenRecordingMissingHint',
                      'Allows paired agents to see your screen.'
                    )}
            </Text>
          )}
        </PermissionItem>
      )}
    </>
  );
  return (
    <Box direction="Column" gap="100">
      {compact ? (
        <>
          <SectionLabel>
            {dt('featureUi.desktopAccess.settings.permissionsTitle', 'macOS Permissions')}
          </SectionLabel>
          <div className={css.PermissionGroup}>{permissions}</div>
        </>
      ) : (
        permissions
      )}
      {showDirectCapture && (
        <DirectCaptureCheck
          supported={snapshot.permissions.direct_capture_check_supported === true}
        />
      )}
      {error && (
        <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
          {error}
        </Text>
      )}
    </Box>
  );
}

function DirectCaptureCheck({ supported }: { supported: boolean }) {
  const dt = useDesktopT();
  const descriptionId = useId();
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState<boolean>();
  const check = async () => {
    setBusy(true);
    setChecked(undefined);
    try {
      setChecked((await requireDesktopAccess().checkDirectCapture()).ok);
    } catch {
      setChecked(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <PermissionItem
      title={dt('featureUi.desktopAccess.permissions.directCapture', 'Direct screen access')}
      action={
        supported && (
          <MacAccessButton
            size="sm"
            className={SheetRowActionIdle}
            aria-describedby={descriptionId}
            disabled={busy}
            pending={busy}
            onClick={() => void check()}
          >
            {dt('featureUi.desktopAccess.permissions.directCaptureCheck', 'Check now')}
          </MacAccessButton>
        )
      }
    >
      <Text id={descriptionId} size="T200" priority="300">
        {supported
          ? dt(
              'featureUi.desktopAccess.permissions.directCaptureHint',
              'Only checks the window list on this Mac. Nothing is saved or shared. macOS may ask now, on the first screenshot, or later.'
            )
          : dt(
              'featureUi.desktopAccess.permissions.directCaptureUnavailable',
              'This helper can’t run the check. macOS may still ask on the first screenshot or later.'
            )}
      </Text>
      {supported && checked !== undefined && (
        <Text size="T200" role={checked ? 'status' : 'alert'}>
          {checked
            ? dt(
                'featureUi.desktopAccess.permissions.directCaptureChecked',
                'Window list checked. macOS may still ask on the first screenshot or later.'
              )
            : dt(
                'featureUi.desktopAccess.permissions.directCaptureFailed',
                'Couldn’t check the window list. Try again when you’re ready.'
              )}
        </Text>
      )}
    </PermissionItem>
  );
}
