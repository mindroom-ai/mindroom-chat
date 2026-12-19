import { KitButton } from '../../ui/kit/Button';
import { Checkbox } from '../../ui/kit/Checkbox';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { CSSProperties, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Text, config } from 'folds';
import { copyToClipboard } from '../../lib/dom';
import { saveFile } from '../../native/nativeFileSave';
import { ContainerColor } from '../../ui/styles/ContainerColor.css';

const RECOVERY_KEY_BOX_STYLE: CSSProperties = {
  padding: config.space.S300,
  border: `${config.borderWidth.B300} solid var(--mr-container-line)`,
  borderRadius: config.radii.R400,
  // The key wraps between its groups of four, never inside one.
  overflowWrap: 'break-word',
};

type RecoveryKeyForOtherAppsProps = { recoveryKey: string };

function RecoveryKeyForOtherApps({ recoveryKey }: RecoveryKeyForOtherAppsProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    copyToClipboard(recoveryKey).then(
      (ok) => setCopied(ok),
      () => undefined
    );
  };
  const handleDownload = () => {
    const blob = new Blob([recoveryKey], { type: 'text/plain;charset=us-ascii' });
    // The iOS app has no downloads; there the platform's save sheet asks where to put it.
    saveFile(blob, 'recovery-key.txt').catch(() => undefined);
  };

  return (
    <>
      <Box className={ContainerColor({ variant: 'SurfaceVariant' })} style={RECOVERY_KEY_BOX_STYLE}>
        <Text as="code" size="T300">
          {recoveryKey}
        </Text>
      </Box>
      <Box gap="200" wrap="Wrap">
        <Chip
          variant="Secondary"
          radii="Pill"
          onClick={handleCopy}
          after={copied ? <Icon size="50" src={Icons.Check} /> : undefined}
        >
          <Text size="B300">{t('sharedUi.deviceVerificationSetup.copy')}</Text>
        </Chip>
        <Chip variant="Secondary" radii="Pill" onClick={handleDownload}>
          <Text size="B300">{t('sharedUi.deviceVerificationSetup.download')}</Text>
        </Chip>
      </Box>
    </>
  );
}

/** `recoveryKey` is the encoded key, kept behind a toggle for other apps. */
type RecoverySavedStepProps = { recoveryKey: string; onDone: () => void };

/** Asks for the recovery password to be written down; Done waits for the person to say so. */
export function RecoverySavedStep({ recoveryKey, onDone }: RecoverySavedStepProps) {
  const { t } = useTranslation();
  const [saved, setSaved] = useState(false);
  const [keyShown, setKeyShown] = useState(false);

  return (
    <Box direction="Column" gap="400">
      <Text size="T300">{t('sharedUi.recoveryPassword.savedIntro')}</Text>
      <Box as="label" alignItems="Center" gap="200">
        <Checkbox size="sm" checked={saved} onChange={() => setSaved((current) => !current)} />
        <Text size="T300">{t('sharedUi.recoveryPassword.savedCheckbox')}</Text>
      </Box>
      <Box direction="Column" gap="200">
        <KitButton
          fullWidth
          type="button"
          fill="None"
          aria-expanded={keyShown}
          onClick={() => setKeyShown((shown) => !shown)}
        >
          <Text as="span" size="B300">
            {t('sharedUi.recoveryPassword.keyToggle')}
          </Text>
        </KitButton>
        {keyShown && <RecoveryKeyForOtherApps recoveryKey={recoveryKey} />}
      </Box>
      <KitButton size="lg" fullWidth tone="primary" disabled={!saved} onClick={onDone}>
        <Text as="span" size="B400">
          {t('sharedUi.recoveryPassword.done')}
        </Text>
      </KitButton>
    </Box>
  );
}
