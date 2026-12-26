import { IconPlug } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { useOpenConnections } from '../destinations/useOpenConnections';
import { SettingTile } from '../ui/SettingTile';
import { KitButton } from '../ui/kit/Button';

/** Settings entry for the in-app page; the browser fallback is independent. */
export function ConnectionsShortcutTile({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  const open = useOpenConnections();
  return (
    <SettingTile
      focusId="connectedAccounts"
      wrapAfter
      title={t('settings.general.connections.title')}
      description={t('mindroomUi.connectionsNav.description')}
      after={
        <KitButton
          size="sm"
          before={<IconPlug size={16} aria-hidden="true" />}
          onClick={() => {
            onOpen();
            open();
          }}
        >
          {t('settings.general.connections.open')}
        </KitButton>
      }
    />
  );
}
