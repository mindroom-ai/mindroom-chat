import { KitButton } from '../../ui/kit/Button';
import { Switch } from '../../ui/kit/Switch';
import React, { useCallback, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Spinner, Text, color } from 'folds';
import { useTranslation } from 'react-i18next';
import { AsyncStatus, useAsyncCallback } from '../../lib/hooks/useAsyncCallback';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { useEmailNotifications } from '../useEmailNotifications';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getNotificationState, usePermissionState } from '../../lib/hooks/usePermission';
import { useSetting } from '../../preferences/useSetting';
import { settingsAtom } from '../../preferences/settings';
import { SettingTile } from '../../ui/SettingTile';
import { SettingsSection } from '../../ui/settings/SettingsSection';
import { MINDROOM_NOTIFICATION_BRAND } from '../../ui/branding/branding';
import { IOSPushNotification } from '../push/IOSPushNotification';

const EMAIL_PUSHER_APP_ID = 'm.email';

/** Whether the homeserver emails notifications to the account's address (an `email` pusher). */
function EmailNotification() {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const lang = useAppLanguageCode();
  const [result, refresh] = useEmailNotifications();

  // Matrix spec, client-server API, `POST /pushers/set`: an email pusher has kind `email` and the
  // address as its push key; kind `null` deletes the pusher.
  const updatePusher = useCallback(
    async (email: string, enable: boolean) => {
      await client.setPusher(
        enable
          ? {
              kind: 'email',
              app_id: EMAIL_PUSHER_APP_ID,
              pushkey: email,
              app_display_name: t(
                'featureUi.settings.notifications.systemNotification.emailNotification'
              ),
              device_display_name: email,
              lang,
              data: { brand: MINDROOM_NOTIFICATION_BRAND },
              append: true,
            }
          : ({ kind: null, app_id: EMAIL_PUSHER_APP_ID, pushkey: email } as never)
      );
      refresh();
    },
    [client, lang, refresh, t]
  );
  const [setState, setEnabled] = useAsyncCallback(updatePusher);

  let description: React.ReactNode;
  if (result === undefined) {
    description = <Spinner size="50" variant="Secondary" />;
  } else if (result === null) {
    description = (
      <span style={{ color: color.Critical.Main }}>
        {t('featureUi.settings.notifications.systemNotification.unexpectedError')}
      </span>
    );
  } else if (!result.email) {
    description = t(
      'featureUi.settings.notifications.systemNotification.yourAccountDoesNotHaveAnyEmail'
    );
  } else {
    description = t('featureUi.settings.notifications.systemNotification.sendToEmailAddress', {
      email: result.email,
    });
  }

  const busy = setState.status === AsyncStatus.Loading;

  return (
    <SettingTile
      focusId="emailNotifications"
      title={t('featureUi.settings.notifications.systemNotification.emailNotification')}
      description={description}
      after={
        result?.email ? (
          busy ? (
            <Spinner variant="Secondary" />
          ) : (
            <Switch
              checked={result.enabled}
              onChange={(value: boolean) => void setEnabled(result.email as string, value)}
            />
          )
        ) : undefined
      }
    />
  );
}

/** Asks the browser to allow notifications; resolves with the answer in Permissions API terms. */
const askBrowserPermission = async (): Promise<PermissionState | undefined> => {
  if (typeof window === 'undefined' || !('Notification' in window)) return undefined;
  const answer = await window.Notification.requestPermission();
  return answer === 'default' ? 'prompt' : answer;
};

/**
 * Desktop notifications need the browser's permission first: an Enable button
 * while it can still be asked, then a switch that only works once granted.
 */
function DesktopNotificationTile({ permission }: { permission: PermissionState }) {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useSetting(settingsAtom, 'showNotifications');
  // Browsers without permission change events report the answer only to the request itself.
  const [answer, setAnswer] = useState<PermissionState>();
  const shown = permission === 'prompt' && answer ? answer : permission;
  const granted = shown === 'granted';

  const enable = () => {
    askBrowserPermission()
      .then((state) => {
        setAnswer(state);
        // Allowing notifications is asking for them, so the switch turns on with the grant.
        if (state === 'granted') setEnabled(true);
      })
      .catch(() => undefined);
  };

  const control =
    shown === 'prompt' ? (
      <KitButton tone="primary" fill="Soft" onClick={enable}>
        <Text as="span" size="B300">
          {t('featureUi.settings.notifications.systemNotification.enable')}
        </Text>
      </KitButton>
    ) : (
      <Switch checked={granted && enabled} disabled={!granted} onChange={setEnabled} />
    );

  const description =
    shown === 'denied'
      ? t('featureUi.settings.notifications.systemNotification.permissionBlocked')
      : t(
          'featureUi.settings.notifications.systemNotification.showDesktopNotificationsWhenMessageArrive'
        );

  return (
    <SettingTile
      focusId="desktopNotifications"
      title={t('featureUi.settings.notifications.systemNotification.desktopNotifications')}
      description={description}
      after={control}
    />
  );
}

function NotificationSoundTile() {
  const { t } = useTranslation();
  const [sounds, setSounds] = useSetting(settingsAtom, 'isNotificationSounds');
  return (
    <SettingTile
      focusId="notificationSound"
      title={t('featureUi.settings.notifications.systemNotification.notificationSound')}
      description={t(
        'featureUi.settings.notifications.systemNotification.playSoundWhenNewMessageArrive'
      )}
      after={<Switch checked={sounds} onChange={setSounds} />}
    />
  );
}

/** Desktop notifications, sounds, native push, and email notifications. */
export function SystemNotification() {
  const { t } = useTranslation();
  const permission = usePermissionState('notifications', getNotificationState());

  return (
    <SettingsSection title={t('featureUi.settings.notifications.systemNotification.system')}>
      {!Capacitor.isNativePlatform() && <DesktopNotificationTile permission={permission} />}
      <NotificationSoundTile />
      <IOSPushNotification />
      <EmailNotification />
    </SettingsSection>
  );
}
