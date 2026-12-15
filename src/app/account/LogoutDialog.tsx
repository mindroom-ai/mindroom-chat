import { CSSProperties, type Ref, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Spinner, Text, color, config } from 'folds';
import type { MatrixClient } from 'matrix-js-sdk';
import { Dialog, Header } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { CriticalSpinner } from '../ui/kit/Button.css';
import { SheetActions } from '../ui/kit/PropertyList';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useAlive } from '../lib/hooks/useAlive';
import { meetingCapturePending } from '../lib/meetingCaptureTypes';
import { createSessionRequestClient, logoutStoredSession } from './lifecycle/initMatrix';
import { logoutClient, MeetingCaptureInProgress } from './lifecycle/sessionLifecycle';
import type { StoredSession } from '../matrix/session/sessions';
import { ContainerColor } from '../ui/styles/ContainerColor.css';
import { describeKnownError } from '../lib/describeError';
import { ErrorDetail } from '../ui/ErrorDetail';

type EncryptionRisk = 'none' | 'unverified-device' | 'no-verification';

export const LOGOUT_DIALOG_TITLE_ID = 'logout-dialog-title';

/**
 * What logging out costs this device: messages it alone can decrypt are lost when cross-signing
 * is not set up, or when this device is not verified and so holds keys nobody else has.
 */
const getEncryptionRisk = async (client: MatrixClient): Promise<EncryptionRisk> => {
  const crypto = client.getCrypto();
  const userId = client.getUserId();
  const deviceId = client.getDeviceId();
  if (!crypto || !userId || !deviceId) return 'none';
  if (!(await crypto.isCrossSigningReady())) return 'no-verification';
  const status = await crypto.getDeviceVerificationStatus(userId, deviceId);
  return status?.crossSigningVerified ? 'none' : 'unverified-device';
};

/**
 * The same for an account that is not active, whose crypto store stays closed: from the keys the
 * homeserver holds for it. Its device counts as verified when the account's self-signing key
 * signed it. Without an answer, the warning stays.
 */
const getStoredSessionEncryptionRisk = async (session: StoredSession): Promise<EncryptionRisk> => {
  const { userId, deviceId } = session;
  try {
    const keys = await createSessionRequestClient(session).downloadKeysForUsers([userId]);
    const selfSigningKeyIds = Object.keys(keys.self_signing_keys?.[userId]?.keys ?? {});
    if (selfSigningKeyIds.length === 0) return 'no-verification';
    const signatures = keys.device_keys[userId]?.[deviceId]?.signatures?.[userId] ?? {};
    return selfSigningKeyIds.some((keyId) => keyId in signatures) ? 'none' : 'unverified-device';
  } catch {
    return 'no-verification';
  }
};

type LogoutDialogProps = {
  handleClose: () => void;
  /** The enclosing ModalLayer supplies the dialog role and name. */
  inModalLayer?: boolean;
  /** An account other than the active one, to log out instead of the active one. */
  session?: StoredSession;
  /** FocusTrap injects this ref for legacy callers such as CommandPaletteRenderer. */
  ref?: Ref<HTMLDivElement>;
};

const RISK_PANEL_SHAPE: CSSProperties = {
  borderRadius: config.radii.R400,
  padding: config.space.S300,
};

/** Confirms logging out, warning first when this device holds the only copy of message keys. */
export function LogoutDialog({
  handleClose,
  inModalLayer = false,
  session,
  ref,
}: LogoutDialogProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const alive = useAlive();
  const [risk, setRisk] = useState<EncryptionRisk>('none');
  const [meetingPending, setMeetingPending] = useState(() => !session && meetingCapturePending());
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState<{ logoutError: unknown }>();

  useEffect(() => {
    let current = true;
    (session ? getStoredSessionEncryptionRisk(session) : getEncryptionRisk(client)).then(
      (next) => {
        if (current) setRisk(next);
      },
      () => undefined
    );
    return () => {
      current = false;
    };
  }, [client, session]);

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    setError(undefined);
    try {
      if (session) {
        await logoutStoredSession(session);
        if (alive()) handleClose();
      } else {
        await logoutClient(client, meetingPending);
      }
    } catch (logoutError) {
      if (!alive()) return;
      if (!session && logoutError instanceof MeetingCaptureInProgress) setMeetingPending(true);
      else setError({ logoutError });
      setLoggingOut(false);
    }
  };

  return (
    <Dialog
      ref={ref}
      role={inModalLayer ? undefined : 'dialog'}
      aria-labelledby={inModalLayer ? undefined : LOGOUT_DIALOG_TITLE_ID}
      variant="Surface"
    >
      <Header
        size="500"
        style={{ paddingBlock: 0, paddingInline: `${config.space.S400} ${config.space.S200}` }}
      >
        <Box grow="Yes">
          <Text id={LOGOUT_DIALOG_TITLE_ID} size="H4">
            {t('sharedUi.logoutDialog.logout')}
          </Text>
        </Box>
      </Header>
      <Box direction="Column" gap="400" style={{ padding: config.space.S400, paddingTop: 0 }}>
        {risk !== 'none' && (
          <Box
            className={ContainerColor({ variant: 'Warning' })}
            style={RISK_PANEL_SHAPE}
            gap="100"
            direction="Column"
          >
            <Box alignItems="Center" gap="200">
              <Icon size="100" src={Icons.Warning} filled />
              <Text size="L400">
                {risk === 'unverified-device'
                  ? t('sharedUi.logoutDialog.unverifiedDevice')
                  : t('sharedUi.logoutDialog.alert')}
              </Text>
            </Box>
            <Text size="T200">
              {risk === 'unverified-device'
                ? t(
                    'sharedUi.logoutDialog.verifyYourDeviceBeforeLoggingOutToSaveYourEncryptedMessages'
                  )
                : t(
                    'sharedUi.logoutDialog.enableDeviceVerificationOrExportYourEncryptedDataFromSettingsToAvoid'
                  )}
            </Text>
          </Box>
        )}
        {meetingPending && !session && (
          <Box
            className={ContainerColor({ variant: 'Warning' })}
            style={RISK_PANEL_SHAPE}
            alignItems="Center"
            gap="200"
          >
            <Icon size="100" src={Icons.Warning} filled />
            <Text size="T200">{t('sharedUi.logoutDialog.meetingAudioWarning')}</Text>
          </Box>
        )}
        <Box direction="Column" gap="100">
          <Text priority="400">{t('sharedUi.logoutDialog.youReAboutToLogOutAreYouSure')}</Text>
          {session && (
            <Text size="T300" priority="300" style={{ overflowWrap: 'anywhere' }}>
              {session.userId}
            </Text>
          )}
        </Box>
        {error && (
          <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
            <b>
              {t('sharedUi.logoutDialog.logoutFailed', {
                error: describeKnownError(t, error.logoutError) ?? '',
              })}
            </b>
            <ErrorDetail error={error.logoutError} />
          </Text>
        )}
        <SheetActions layout="stacked">
          <KitButton
            tone="critical"
            fill="Solid"
            onClick={() => void handleLogout()}
            disabled={loggingOut}
            before={
              loggingOut ? (
                <Spinner variant="Critical" fill="Solid" size="200" className={CriticalSpinner} />
              ) : undefined
            }
          >
            {t('sharedUi.logoutDialog.logout')}
          </KitButton>
          <KitButton tone="neutral" onClick={handleClose} disabled={loggingOut}>
            {t('sharedUi.logoutDialog.cancel')}
          </KitButton>
        </SheetActions>
      </Box>
    </Dialog>
  );
}
