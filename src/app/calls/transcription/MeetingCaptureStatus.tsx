import { useEffect, useMemo, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { desktopBridge } from '../../lib/nativeShell';
import type {
  MeetingCaptureHost,
  MeetingCaptureTelemetry,
  MeetingInputDevices,
} from '../../lib/meetingCaptureTypes';
import { DialogCloseButton } from '../../ui/DialogChrome';
import { Select } from '../../ui/kit/Select';
import { KitButton } from '../../ui/kit/Button';
import {
  useRoomMeetingCapture,
  type CaptureProblem,
  type CaptureView,
  type MeetingCaptureControls,
} from './meetingCaptureState';
import * as css from './MeetingCaptureStatus.css';

const copy = 'featureUi.calls.meeting';
const glyph = {
  live: Icons.Mic,
  paused: Icons.Pause,
  consent: Icons.Info,
  saved: Icons.Check,
  checking: Icons.Clock,
  savedWithGaps: Icons.Warning,
  empty: Icons.Info,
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

const micLabel = 'featureUi.calls.devices.microphone';
const settingsLabel = 'featureUi.quickCapture.screenshot.openSettings';

function MeetingMeters({
  devices,
  subscribe,
  settings,
}: {
  devices: MeetingInputDevices;
  subscribe: NonNullable<MeetingCaptureHost['subscribeTelemetry']>;
  settings?: () => void;
}) {
  const { t } = useTranslation();
  const [sample, setSample] = useState<MeetingCaptureTelemetry>();
  const { sessionId, revision } = devices;
  useEffect(() => {
    let live = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = subscribe(sessionId, (value) => {
        if (!live || value.sessionId !== sessionId || value.revision !== revision) return;
        setSample(value);
        clearTimeout(timeout);
        timeout = setTimeout(() => setSample(undefined), 1000);
      });
    } catch {
      // The capture bridge may have been torn down during navigation.
    }
    return () => {
      live = false;
      clearTimeout(timeout);
      unsubscribe?.();
    };
  }, [subscribe, sessionId, revision]);
  const lanes = [
    ['mic', t(micLabel), sample?.micLevel],
    ['app', t(`${copy}.appAudio`), sample?.remoteLevel],
  ] as const;
  return (
    <>
      {lanes.map(([id, label, level]) => (
        <span key={id} className={css.Lane}>
          <Text as="span" size="T200">
            {label}
          </Text>
          <span className={css.Track} aria-hidden>
            <span className={css.Fill} style={{ transform: `scaleX(${level ?? 0})` }} />
          </span>
        </span>
      ))}
      <span aria-live="polite" className={css.Cues}>
        {sample?.micSilent && (
          <Text as="span" size="T200">
            {t(`${copy}.noMic`)}
          </Text>
        )}
        {sample?.remoteSilent && (
          <Text as="span" size="T200">
            {t(`${copy}.noApp`)}
          </Text>
        )}
      </span>
      {sample?.checkSystemAudio && settings && (
        <KitButton className={css.Action} size="sm" fill="None" onClick={settings}>
          {t(settingsLabel)}
        </KitButton>
      )}
    </>
  );
}

function MeetingLiveControls({
  roomId,
  recording,
  controller,
  hasPermissionAction,
}: {
  roomId: string;
  recording: NonNullable<CaptureView['recording']>;
  controller: MeetingCaptureControls;
  hasPermissionAction: boolean;
}) {
  const { t } = useTranslation();
  const host = desktopBridge()?.meetingCapture;
  const owner = useMemo(
    () => ({ host, roomId, recording, controller }),
    [host, roomId, recording, controller]
  );
  const [snapshot, setSnapshot] = useState<{ owner: typeof owner; devices: MeetingInputDevices }>();
  const [forwarding, setForwarding] = useState<typeof snapshot>();
  useEffect(() => {
    const subscribe = host?.subscribeInputDevices;
    if (!host || !subscribe) return undefined;
    let live = true;
    let unsubscribe: (() => void) | undefined;
    let revision = 0;
    void host
      .getStatus()
      .then(({ activeSession }) => {
        if (
          !live ||
          !activeSession ||
          activeSession.paused ||
          activeSession.destinationId !== roomId ||
          activeSession.appName !== recording.appName
        )
          return;
        const { sessionId } = activeSession;
        unsubscribe = subscribe(sessionId, (devices) => {
          if (!live || devices.sessionId !== sessionId || devices.revision <= revision) return;
          revision = devices.revision;
          setSnapshot({ owner, devices });
        });
      })
      .catch(() => undefined);
    return () => {
      live = false;
      unsubscribe?.();
    };
  }, [host, owner, roomId, recording]);
  if (snapshot?.owner !== owner) return null;
  const { devices } = snapshot;
  if (!devices.running)
    return (
      <Text as="span" size="T200">
        {t('featureUi.calls.panel.reconnecting')}
      </Text>
    );
  const setInputDevice = host?.setInputDevice;
  const subscribe = host?.subscribeTelemetry;
  return (
    <div className={css.Live}>
      {setInputDevice && (
        <div className={css.MicPicker}>
          <Select
            ariaLabel={t(micLabel)}
            size="sm"
            variant="ghost"
            value={devices.selectedId ?? undefined}
            disabled={forwarding === snapshot}
            options={devices.devices.map(({ id, label, bluetooth }) => ({
              value: id,
              label,
              detail: [
                id === devices.defaultId && t('featureUi.calls.devices.systemDefault'),
                id === devices.suggestedId && t(`${copy}.likelyMic`),
                bluetooth && t(`${copy}.confirmMic`),
              ]
                .filter(Boolean)
                .join(' · '),
            }))}
            onChange={(id) => {
              setForwarding(snapshot);
              void setInputDevice(devices.sessionId, devices.revision, id)
                .catch(() => undefined)
                .finally(() => setForwarding((old) => (old === snapshot ? undefined : old)));
            }}
          />
        </div>
      )}
      {subscribe && (
        <MeetingMeters
          key={devices.revision}
          devices={devices}
          subscribe={subscribe}
          settings={hasPermissionAction ? undefined : () => controller.permission('system-audio')}
        />
      )}
    </div>
  );
}

function MeetingWaitTime({ since }: { since: number }) {
  const { t, i18n } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const digits = new Intl.NumberFormat(i18n.language, {
    useGrouping: false,
    minimumIntegerDigits: 2,
  });
  return (
    <time
      dir="ltr"
      className={css.WaitTime}
      dateTime={`PT${seconds}S`}
      title={t(`${copy}.elapsed`)}
    >
      {`${digits.format(Math.floor(seconds / 60))}:${digits.format(seconds % 60)}`}
    </time>
  );
}

export function MeetingCaptureStatus({ roomId }: { roomId: string }) {
  const { t } = useTranslation();
  const { state, controller, dismiss, openResult, canRecover } = useRoomMeetingCapture();
  if (!controller || state?.roomId !== roomId || state.dismissed) return null;
  const {
    recording,
    stopping,
    finishing,
    progress,
    result,
    pending,
    prompting,
    issue,
    gap,
    empty,
  } = state;
  const message = result
    ? gap
      ? 'savedWithGaps'
      : 'saved'
    : recording?.phase === 'live' || recording?.phase === 'paused'
      ? recording.phase
      : prompting
        ? 'consent'
        : pending || recording
          ? 'checking'
          : empty
            ? 'empty'
            : undefined;
  const phase = progress?.stage;
  const dismissible = !recording && !pending && !prompting && !progress;
  if (!message && !phase && !issue && !gap) return null;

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
        run: () => openResult?.(result),
      }
    : permission
      ? {
          label: t(settingsLabel),
          run: () => controller.permission(permission),
        }
      : canRecover
        ? { label: t('featureUi.lobby.roomItem.openRoom'), run: () => controller.open(roomId) }
        : undefined;
  return (
    <div className={css.Strip} data-meeting-capture="">
      <div className={css.Details}>
        <div className={css.State}>
          {phase ? (
            <span className={css.Signal} role="progressbar" aria-label={t(`${copy}.${phase}`)}>
              <span className={css.ProgressRing} />
            </span>
          ) : (
            <span aria-hidden className={css.Signal} data-phase={message ?? 'warning'}>
              <Icon src={message ? glyph[message] : Icons.Warning} size="100" />
            </span>
          )}
          <Text as="span" size="B300" role="status">
            {phase
              ? t(`${copy}.${phase}`)
              : message
                ? t(`${copy}.${message}`)
                : problem || gapNotice}
          </Text>
          {progress && <MeetingWaitTime since={progress.since} />}
        </div>
        {phase && phase !== 'stopping' && (
          <Text as="span" size="T200">
            {t(`${copy}.stopped`)}
          </Text>
        )}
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
        {(message || phase) && problem && (
          <Text as="span" size="T200" role="alert">
            {problem}
          </Text>
        )}
        {gapNotice && (message || phase || problem) && (
          <Text as="span" size="T200">
            {gapNotice}
          </Text>
        )}
      </div>
      {recording?.phase === 'live' && !recording.paused && !stopping && !finishing && !result && (
        <MeetingLiveControls
          roomId={roomId}
          recording={recording}
          controller={controller}
          hasPermissionAction={Boolean(permission)}
        />
      )}
      {(recording || next || dismissible) && (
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
          {dismissible && (
            <DialogCloseButton
              iconSize="100"
              label={t(`${copy}.dismissStatus`)}
              onClick={() => dismiss?.(state)}
            />
          )}
        </div>
      )}
    </div>
  );
}
