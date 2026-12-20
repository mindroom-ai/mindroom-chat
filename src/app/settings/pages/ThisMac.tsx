import { useTranslation } from 'react-i18next';
import { MeetingDetectionSettings } from '../../calls/transcription/MeetingDetectionSettings';
import { useMeetingCapture } from '../../calls/transcription/meetingCaptureState';
import { ThisMacDesktopAccessSections } from '../../desktop-access/ThisMacDesktopAccessSections';
import { desktopBridge, isDesktopAccessAvailable } from '../../lib/nativeShell';
import { SettingsSection } from '../../ui/settings/SettingsSection';

/** Lazy body of This Mac, with Meeting detection above the snapshot-driven sections. */
export function ThisMac() {
  const { t } = useTranslation();
  const { state, controller } = useMeetingCapture();
  return (
    <>
      {desktopBridge()?.meetingCapture && state?.status?.supported && controller && (
        <SettingsSection title={t('featureUi.settings.meetingDetection.section')}>
          <MeetingDetectionSettings
            permissions={state.status.permissions}
            permission={controller.permission}
          />
        </SettingsSection>
      )}
      {isDesktopAccessAvailable() && <ThisMacDesktopAccessSections />}
    </>
  );
}
