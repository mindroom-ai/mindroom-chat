import { useTranslation } from 'react-i18next';
import { MeetingDetectionSettings } from '../../calls/transcription/MeetingDetectionSettings';
import { useMeetingCapture } from '../../calls/transcription/meetingCaptureState';
import { ThisMacDesktopAccessSections } from '../../desktop-access/ThisMacSettingsPage';
import { desktopBridge, isDesktopAccessAvailable } from '../../lib/nativeShell';
import { SettingsPageFrame, type SettingsPageProps } from '../../ui/settings/SettingsPageFrame';
import { SettingsSection } from '../../ui/settings/SettingsSection';

export function ThisMac({ requestClose }: SettingsPageProps) {
  const { t } = useTranslation();
  const { state, controller } = useMeetingCapture();
  return (
    <SettingsPageFrame
      title={t('featureUi.desktopAccess.settings.title')}
      requestClose={requestClose}
    >
      {isDesktopAccessAvailable() && <ThisMacDesktopAccessSections />}
      {desktopBridge()?.meetingCapture && state?.status?.supported && controller && (
        <SettingsSection title={t('featureUi.settings.meetingDetection.section')}>
          <MeetingDetectionSettings
            permissions={state.status.permissions}
            permission={controller.permission}
          />
        </SettingsSection>
      )}
    </SettingsPageFrame>
  );
}
