import { Button, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useMeetingCapture, type CaptureProblem } from './meetingCaptureState';
import * as css from './CallRow.css';

const issueKind = (issue: CaptureProblem) => {
  switch (issue) {
    case 'destinationsUnavailable':
    case 'destinationChanged':
    case 'backendOff':
      return 'ineligible';
    case 'roomBusy':
      return 'roomBusy';
    case 'MICROPHONE_DENIED':
    case 'SYSTEM_AUDIO_DENIED':
      return 'permission';
    case 'deliveryUnconfirmed':
      return 'unconfirmed';
    default:
      return 'failed';
  }
};

export function MeetingCaptureStatus({ roomId }: { roomId: string }) {
  const { t } = useTranslation();
  const { state, controller } = useMeetingCapture();
  if (!controller || state?.roomId !== roomId) return null;
  const { recording, stopping, finishing, result, pending, prompting, issue, gap } = state;
  const message = result
    ? 'saved'
    : finishing || stopping
      ? 'finishing'
      : recording?.phase === 'live'
        ? 'live'
        : recording?.phase === 'paused'
          ? 'paused'
          : prompting
            ? 'consent'
            : pending || recording
              ? 'checking'
              : undefined;
  if (!message && !issue) return null;
  return (
    <div className={css.MeetingNotice} data-meeting-capture="">
      {message && (
        <div className={css.Header} role="status">
          <Icon src={Icons.Mic} size="100" aria-hidden />
          <Text as="span" size="T300" className={css.Title}>
            {t(`featureUi.calls.meeting.${message}`)}
          </Text>
          {recording && (
            <Text as="span" size="T300">
              <bdi>{recording.appName}</bdi>
            </Text>
          )}
        </div>
      )}
      {issue && (
        <Text as="p" size="T300" role="alert">
          {t(`featureUi.calls.meeting.issue.${issueKind(issue)}`)}
        </Text>
      )}
      {gap && (
        <Text as="p" size="T200">
          {t('featureUi.calls.meeting.gap')}
        </Text>
      )}
      {recording && (
        <div className={css.Actions}>
          <Button
            size="300"
            radii="Pill"
            variant="Secondary"
            fill="Soft"
            disabled={stopping}
            onClick={() => controller.control(recording.paused ? 'resume' : 'pause')}
          >
            <Text size="B300">
              {t(
                recording.paused
                  ? 'featureUi.calls.meeting.resume'
                  : 'featureUi.calls.meeting.pause'
              )}
            </Text>
          </Button>
          <Button
            size="300"
            radii="Pill"
            variant="Secondary"
            fill="Soft"
            disabled={stopping}
            onClick={() => controller.control('stop')}
          >
            <Text size="B300">{t('featureUi.calls.meeting.stop')}</Text>
          </Button>
        </div>
      )}
      {result && (
        <button
          type="button"
          className={css.Link}
          onClick={() => controller.open(result.destination.id, result.eventId)}
        >
          <Text size="T300">{t('featureUi.calls.meeting.open')}</Text>
        </button>
      )}
    </div>
  );
}
