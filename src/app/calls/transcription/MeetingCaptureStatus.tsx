import { useEffect, useMemo, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { desktopBridge } from '../../lib/nativeShell';
import type {
  MeetingCaptureHost,
  MeetingCaptureTelemetry,
  MeetingInputDevices,
} from '../../lib/meetingCaptureTypes';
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
  offRecord: Icons.Pause,
  holding: Icons.Clock,
  discarded: Icons.Check,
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
  const subscribe = recording.privacyWindowMs ? undefined : host?.subscribeTelemetry;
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

function HoldCountdown({ until }: { until: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (performance.now() >= until) return undefined;
    const timer = setInterval(() => {
      const time = performance.now();
      setNow(time);
      if (time >= until) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [until]);
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  return seconds ? t(`${copy}.holding`, { seconds }) : t(`${copy}.sendingRemaining`);
}

function stripMessage({
  recording,
  stopping,
  finishing,
  result,
  pending,
  prompting,
  issue,
  gap,
  discarded,
}: CaptureView): keyof typeof glyph | undefined {
  if (result) return 'saved';
  if (issue === 'deliveryUnconfirmed') return undefined;
  if (recording?.phase === 'holding') return 'holding';
  if (stopping) return 'stopping';
  if (finishing) return 'finishing';
  if (recording?.offRecord) return 'offRecord';
  if (recording?.phase === 'live' || recording?.phase === 'paused') return recording.phase;
  if (prompting) return 'consent';
  if (pending || recording) return 'checking';
  return !issue && !gap && discarded ? 'discarded' : undefined;
}

export function MeetingCaptureStatus({ roomId }: { roomId: string }) {
  const { t } = useTranslation();
  const { state, controller, canRecover } = useRoomMeetingCapture();
  if (!controller || state?.roomId !== roomId) return null;
  const { recording, stopping, finishing, result, issue, gap, discarded } = state;
  const holdingUntil = recording?.holdingUntil;
  const message = stripMessage(state);
  if (!message && !issue && !gap && !discarded) return null;

  const problem = issue && t(`${copy}.issue.${issueKind(issue)}`);
  const notices = [
    gap ? t(`${copy}.gap`) : undefined,
    discarded ? t(`${copy}.discarded`) : undefined,
  ];
  const primary = message ? t(`${copy}.${message}`) : (problem ?? notices[0] ?? notices[1]);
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
          <span aria-hidden className={css.Signal} data-phase={message}>
            <Icon src={message ? glyph[message] : Icons.Warning} size="100" />
          </span>
          <Text as="span" size="B300" role="status">
            {message === 'holding' && holdingUntil !== undefined ? (
              <HoldCountdown until={holdingUntil} />
            ) : (
              primary
            )}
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
        {recording?.privacyWindowMs && !recording.paused && message !== 'holding' && (
          <Text as="span" size="T200" className={css.Delay}>
            {t(`${copy}.privacyDelay`)}
          </Text>
        )}
        {notices.map(
          (notice) =>
            notice &&
            notice !== primary && (
              <Text key={notice} as="span" size="T200">
                {notice}
              </Text>
            )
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
      {(recording || next) && (
        <div className={message === 'holding' ? css.HoldActions : css.Actions}>
          {message === 'holding' ? (
            <KitButton
              className={css.Action}
              size="sm"
              tone="critical"
              onClick={({ detail }) => {
                // Also guard against a reflow putting discard under a repeated click.
                if (detail <= 1) controller.control('discardAndEnd');
              }}
            >
              {t(`${copy}.discardRemaining`)}
            </KitButton>
          ) : (
            recording && (
              <>
                <KitButton
                  className={css.Action}
                  size="sm"
                  fill="None"
                  disabled={stopping}
                  onClick={() => controller.control(recording.paused ? 'resume' : 'pause')}
                >
                  {t(
                    recording.paused
                      ? `${copy}.resume`
                      : recording.privacyWindowMs
                        ? `${copy}.discardPause`
                        : `${copy}.pause`
                  )}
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
            )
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
