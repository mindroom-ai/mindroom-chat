import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { externalOpenProps, isDesktopApp } from '../lib/nativeShell';
import { KitButton } from '../ui/kit/Button';

export const CHROME_WEB_STORE_URL =
  'https://chromewebstore.google.com/detail/mindroom-browser-control/fhemaejefdfpeohidegklmbpbnbbinij';

export function ExtensionStoreButton({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  return (
    <KitButton
      size="sm"
      tone="primary"
      fill="Soft"
      disabled={disabled}
      style={{ maxWidth: '100%', whiteSpace: 'normal' }}
      after={<Icon size="100" src={Icons.External} aria-hidden />}
      {...externalOpenProps(CHROME_WEB_STORE_URL)}
      onClick={() => {
        if (!isDesktopApp()) window.open(CHROME_WEB_STORE_URL, '_blank', 'noopener,noreferrer');
      }}
    >
      {t('featureUi.desktopAccess.browserControl.installFromChromeWebStore')}
    </KitButton>
  );
}
