import { Switch } from '../../ui/kit/Switch';
import { useState } from 'react';
import { Box, Spinner, Text, color, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { Dialog, Header } from '../../ui/glass/GlassPrimitives';
import { KitButton } from '../../ui/kit/Button';
import { Button as kitButton, CriticalSpinner } from '../../ui/kit/Button.css';
import { flowActionLink } from '../../ui/styles/actionLink.css';
import { SheetActions } from '../../ui/kit/PropertyList';
import { SettingTile } from '../../ui/SettingTile';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useAlive } from '../../lib/hooks/useAlive';
import { getAccountManagementUrl } from '../useAccountManagement';
import { useServerConfigs } from '../../matrix/ServerConfigsLoader';
import { getActiveSession } from '../../matrix/session/sessions';
import { removeCurrentClientSessionAndReload } from '../lifecycle/sessionLifecycle';
import { SettingsCard } from '../../ui/settings/SettingsCard';
import { AuthenticationCancelled, useAuthenticatedAction } from '../uia/useAuthenticatedAction';
import { ModalLayer } from '../../ui/ModalLayer';
import { describeKnownError } from '../../lib/describeError';
import { ErrorDetail } from '../../ui/ErrorDetail';

const KEY = 'featureUi.settings.account.accountDeactivation';

/** The provider's deactivation page when the homeserver delegates accounts (MSC2965, MSC4191). */
const useProviderDeactivationUrl = (): string | undefined => {
  const metadata = useServerConfigs().authMetadata;
  return metadata && getAccountManagementUrl(metadata, { action: 'org.matrix.account_deactivate' });
};

type ConfirmProps = {
  busy: boolean;
  error?: { failure: unknown };
  onCancel: () => void;
  onConfirm: (erase: boolean) => void;
};

/** Spells out what deactivation does and offers to erase the account data with it. */
function ConfirmDeactivation({ busy, error, onCancel, onConfirm }: ConfirmProps) {
  const { t } = useTranslation();
  const [erase, setErase] = useState(false);
  const eraseLabel = t(`${KEY}.eraseAccountDataIfSupported`);

  return (
    <ModalLayer aria-labelledby="deactivate-title" onClose={onCancel} busy={busy}>
      <Dialog variant="Surface">
        <Header
          size="500"
          style={{ paddingBlock: 0, paddingInline: `${config.space.S400} ${config.space.S200}` }}
        >
          <Box grow="Yes">
            <Text id="deactivate-title" size="H4">
              {t(`${KEY}.deleteDeactivateAccount`)}
            </Text>
          </Box>
        </Header>
        <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
          <Text size="T300">{t(`${KEY}.thisWillRequestAccountDeactivationOnYour`)}</Text>
          <SettingTile
            title={eraseLabel}
            description={t(`${KEY}.ifEnabledTheHomeserverMayPermanentlyErase`)}
            after={
              <Switch
                tone="critical"
                aria-label={eraseLabel}
                checked={erase}
                onChange={setErase}
                disabled={busy}
              />
            }
          />
          {error && (
            <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
              {t(`${KEY}.deactivationFailed`, {
                error: describeKnownError(t, error.failure) ?? '',
              })}
              <ErrorDetail error={error.failure} />
            </Text>
          )}
          <SheetActions layout="stacked">
            <KitButton
              tone="critical"
              fill="Solid"
              disabled={busy}
              before={
                busy ? (
                  <Spinner size="100" variant="Critical" fill="Solid" className={CriticalSpinner} />
                ) : undefined
              }
              onClick={() => onConfirm(erase)}
            >
              {t(`${KEY}.deleteDeactivate`)}
            </KitButton>
            <KitButton tone="neutral" disabled={busy} onClick={onCancel}>
              {t(`${KEY}.cancel`)}
            </KitButton>
          </SheetActions>
        </Box>
      </Dialog>
    </ModalLayer>
  );
}

/**
 * Deactivates the signed-in account on its homeserver, asking for the password or single
 * sign-on again; then this device forgets the account and another stored one takes over.
 */
export function AccountDeactivation() {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const alive = useAlive();
  const providerUrl = useProviderDeactivationUrl();
  const { run, prompt } = useAuthenticatedAction();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ failure: unknown }>();

  const deactivate = (erase: boolean) => {
    setBusy(true);
    setError(undefined);
    run((auth) => client.deactivateAccount(auth, erase))
      .then(() => removeCurrentClientSessionAndReload(client, getActiveSession()))
      .catch((failure: unknown) => {
        if (!alive()) return;
        setBusy(false);
        if (failure instanceof AuthenticationCancelled) return;
        setError({ failure });
      });
  };

  const close = () => {
    if (busy) return;
    setConfirming(false);
    setError(undefined);
  };

  return (
    <Box direction="Column" gap="100">
      <Text size="L400" data-settings-heading="">
        {t(`${KEY}.accountManagement`)}
      </Text>
      <SettingsCard>
        <SettingTile
          focusId="deactivateAccount"
          title={t(`${KEY}.deleteDeactivateAccount`)}
          description={t(
            providerUrl ? `${KEY}.descriptionWithProvider` : `${KEY}.descriptionWithoutProvider`
          )}
          wrapAfter
          after={
            <Box gap="200" wrap="Wrap" justifyContent="End">
              {providerUrl && (
                <a
                  href={providerUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className={`${kitButton({ size: 'sm', tone: 'neutral', fill: 'Soft' })} ${flowActionLink}`}
                >
                  <Text as="span" size="B300">
                    {t(`${KEY}.openProviderPortal`)}
                  </Text>
                </a>
              )}
              <KitButton
                size="sm"
                tone="critical"
                fill="Soft"
                style={{ maxInlineSize: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
                onClick={() => setConfirming(true)}
              >
                <Text as="span" size="B300">
                  {t(`${KEY}.deleteDeactivate`)}
                </Text>
              </KitButton>
            </Box>
          }
        />
      </SettingsCard>
      {confirming && (
        <ConfirmDeactivation busy={busy} error={error} onCancel={close} onConfirm={deactivate} />
      )}
      {prompt}
    </Box>
  );
}
