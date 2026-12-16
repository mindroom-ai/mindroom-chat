import { useState } from 'react';
import { Button, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { SettingTile } from '../../ui/SettingTile';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  clearAllCacheAndReload,
  MeetingCaptureInProgress,
} from '../../account/lifecycle/sessionLifecycle';
import { PrefetchSettings } from './PrefetchSettings';
import { StorageStatusCard } from './StorageStatusCard';
import { SettingsPageFrame, type SettingsPageProps } from '../../ui/settings/SettingsPageFrame';
import { SettingsSection } from '../../ui/settings/SettingsSection';
import { SequenceCardStyle } from '../../ui/settings/styles.css';

/** What this device loads ahead in the background, and the cache it keeps. */
export function StorageOffline({ requestClose }: SettingsPageProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const [notice, setNotice] = useState<string>();

  return (
    <SettingsPageFrame
      title={t('featureUi.settings.menu.pages.storage')}
      requestClose={requestClose}
    >
      <StorageStatusCard />
      <PrefetchSettings className={SequenceCardStyle} />
      <SettingsSection>
        <SettingTile
          focusId="clearCache"
          title={t('featureUi.settings.about.clearCacheAndReload')}
          description={
            <span role="status">
              {notice ?? t('featureUi.settings.about.clearCacheDescription')}
            </span>
          }
          after={
            <Button
              size="300"
              radii="300"
              variant="Secondary"
              fill="Soft"
              outlined
              onClick={() => {
                setNotice(undefined);
                void clearAllCacheAndReload(client).catch((error: unknown) => {
                  if (error instanceof MeetingCaptureInProgress)
                    setNotice(t('sharedUi.partUnavailable.finishMeeting'));
                  else throw error;
                });
              }}
            >
              <Text size="B300">{t('featureUi.settings.about.clearCache')}</Text>
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageFrame>
  );
}
