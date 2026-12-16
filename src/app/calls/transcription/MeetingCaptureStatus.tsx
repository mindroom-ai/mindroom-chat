import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { KitButton } from '../../ui/kit/Button';
import { useRoomMeetingCapture, type CaptureProblem } from './meetingCaptureState';
import * as css from './MeetingCaptureStatus.css';

const copy = 'featureUi.calls.meeting';
const glyph = {
  live: Icons.Mic,
  paused: Icons.Pause,
  consent: Icons.Info,
  saved: Icons.Check,
  checking: Icons.Clock,
  stopping: Icons.Clock,
  finishing: Icons.Clock,
};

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
  const { state, controller, canRecover } = useRoomMeetingCapture();
  if (!controller || state?.roomId !== roomId) return null;
  const { recording, stopping, finishing, result, pending, prompting, issue, gap } = state;
  const unconfirmed = issue === 'deliveryUnconfirmed';
  const message = result
    ? 'saved'
    : unconfirmed
      ? undefined
      : stopping
        ? 'stopping'
        : finishing
          ? 'finishing'
          : recording?.phase === 'live' || recording?.phase === 'paused'
            ? recording.phase
            : prompting
              ? 'consent'
              : pending || recording
                ? 'checking'
                : undefined;
  if (!message && !issue && !gap) return null;

  const problem = issue && t(`${copy}.issue.${issueKind(issue)}`);
  const gapNotice = gap && t(`${copy}.gap`);
  const destination = recording?.destination ?? result?.destination;
  const permission =
    issue === 'MICROPHONE_DENIED'
      ? 'microphone'
      : issue === 'SYSTEM_AUDIO_DENIED' && 'system-audio';
  const next = result
    ? {
        label: t(`${copy}.open`),
        run: () => controller.open(result.destination.id, result.eventId),
      }
    : permission
      ? {
          label: t('featureUi.quickCapture.screenshot.openSettings'),
          run: () => controller.permission(permission),
        }
      : canRecover
        ? { label: t('featureUi.lobby.roomItem.openRoom'), run: () => controller.open(roomId) }
        : undefined;
  return (
    <div className={css.Strip} data-meeting-capture="">
      <div className={css.Details}>
        <div className={css.State}>
          <span aria-hidden className={css.Signal} data-phase={message}>
            <Icon src={message ? glyph[message] : Icons.Warning} size="100" />
          </span>
          <Text as="span" size="B300" role="status">
            {message ? t(`${copy}.${message}`) : problem || gapNotice}
          </Text>
        </div>
        {destination && (
          <div className={css.Context}>
            {recording && (
              <Text as="span" size="T200" className={css.App} title={recording.appName}>
                <bdi>{recording.appName}</bdi>
              </Text>
            )}
            <Text as="span" size="T200" className={css.Audience}>
              {t(destination.personal ? `${copy}.private` : `${copy}.shared`)}
            </Text>
          </div>
        )}
        {message && problem && (
          <Text as="span" size="T200" role="alert">
            {problem}
          </Text>
        )}
        {gapNotice && (message || problem) && (
          <Text as="span" size="T200">
            {gapNotice}
          </Text>
        )}
      </div>
      {(recording || next) && (
        <div className={css.Actions}>
          {recording && (
            <>
              <KitButton
                className={css.Action}
                size="sm"
                fill="None"
                disabled={stopping}
                onClick={() => controller.control(recording.paused ? 'resume' : 'pause')}
              >
                {t(recording.paused ? `${copy}.resume` : `${copy}.pause`)}
              </KitButton>
              <KitButton
                className={css.Action}
                size="sm"
                tone="critical"
                disabled={stopping}
                onClick={() => controller.control('stop')}
              >
                {t(`${copy}.stop`)}
              </KitButton>
            </>
          )}
          {next && (
            <KitButton
              className={css.Action}
              size="sm"
              tone={result ? 'primary' : 'neutral'}
              onClick={next.run}
            >
              {next.label}
            </KitButton>
          )}
        </div>
      )}
    </div>
  );
}
