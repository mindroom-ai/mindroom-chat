import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Icons, Text } from 'folds';
import { FormSheet } from '../ui/kit/FormSheet';
import { KitButton } from '../ui/kit/Button';
import { CallControl } from './CallControls';
import { screenShareIsInAppOnly } from './callSupport';
import { isNativeScreenShareAvailable, type IosScreenSource } from './nativeScreenShare';
import type { CallState, RoomCall } from './RoomCall';
import * as css from './CallPanel.css';

function useVisualConsent(call: RoomCall, field: 'agentCameraAvailable' | 'agentScreenAvailable') {
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!confirm) return undefined;
    return call.subscribe(() => {
      if (!call.getState()[field]) setConfirm(false);
    });
  }, [call, confirm, field]);
  return { confirm, open: () => setConfirm(true), close: () => setConfirm(false) };
}

function PlainMediaDisclosure({ call }: { call: RoomCall }) {
  const { t } = useTranslation();
  return call.room.hasEncryptionStateEvent() ? null : (
    <Text size="T400">{t('featureUi.calls.visual.plain')}</Text>
  );
}

/** The same toolbar position as a human call, but this camera needs separate consent. */
export function AgentCameraControl({ call, state }: { call: RoomCall; state: CallState }) {
  const { t } = useTranslation();
  const { confirm, open, close } = useVisualConsent(call, 'agentCameraAvailable');
  const sharing = state.visualSource === 'camera';
  const allowed = !!state.agentCameraAvailable;
  const ios = screenShareIsInAppOnly() || isNativeScreenShareAvailable();
  const start = (event: MouseEvent<HTMLButtonElement>, facing?: 'user' | 'environment') => {
    close();
    if (facing) void call.startAgentCamera(event.nativeEvent, facing);
    else void call.startAgentCamera(event.nativeEvent);
  };
  return (
    <>
      <CallControl
        label={t(
          sharing ? 'featureUi.call.controls.stopCamera' : 'featureUi.call.controls.startCamera'
        )}
        description={allowed || sharing ? undefined : t('featureUi.calls.visual.cameraRequires')}
        icon={
          sharing ? (state.copilotShare ? Icons.VideoCamera : Icons.Clock) : Icons.VideoCameraMute
        }
        pressed={sharing && !!state.copilotShare}
        held={!allowed && !sharing}
        onClick={() => {
          if (sharing) call.stopAgentVisualShare();
          else open();
        }}
      />
      {confirm && allowed && (
        <FormSheet
          title={t('featureUi.calls.visual.confirmTitle')}
          closeLabel={t('threadActions.cancel')}
          onClose={close}
          footer={
            ios ? (
              <Box gap="200" wrap="Wrap">
                <KitButton tone="warning" onClick={(event) => start(event, 'user')}>
                  {t('featureUi.calls.visual.frontCamera')}
                </KitButton>
                <KitButton tone="warning" onClick={(event) => start(event, 'environment')}>
                  {t('featureUi.calls.visual.rearCamera')}
                </KitButton>
              </Box>
            ) : (
              <KitButton tone="warning" onClick={(event) => start(event)}>
                {t('featureUi.calls.visual.confirm')}
              </KitButton>
            )
          }
        >
          <Text size="T400">{t('featureUi.calls.visual.disclosure')}</Text>
          <PlainMediaDisclosure call={call} />
        </FormSheet>
      )}
    </>
  );
}

export function AgentIosScreenControl({
  call,
  state,
  agent,
}: {
  call: RoomCall;
  state: CallState;
  agent: string;
}) {
  const { t } = useTranslation();
  const { confirm, open, close } = useVisualConsent(call, 'agentScreenAvailable');
  const { visualSource } = state;
  const sharing = visualSource === 'ios_app' || visualSource === 'ios_screen';
  const allowed = !!state.agentScreenAvailable;
  const start = (source: IosScreenSource, event: MouseEvent<HTMLButtonElement>) => {
    close();
    void call.startAgentScreenShare(
      source,
      event.nativeEvent,
      source === 'ios_screen'
        ? {
            title: t('featureUi.call.controls.startEntireScreenShare'),
            body: t('featureUi.calls.visual.iosScreenDisclosure'),
            caption: t('featureUi.calls.panel.nativeScreenShareSheetCaption'),
            cancel: t('threadActions.cancel'),
          }
        : undefined
    );
  };
  return (
    <>
      <CallControl
        label={
          sharing
            ? t(
                visualSource === 'ios_app'
                  ? 'featureUi.call.controls.stopAppShare'
                  : 'featureUi.call.controls.stopEntireScreenShare'
              )
            : t('featureUi.calls.panel.shareWithAgent', { agent })
        }
        description={
          allowed || visualSource ? undefined : t('featureUi.calls.visual.iosScreenRequires')
        }
        icon={sharing && !state.copilotShare ? Icons.Clock : Icons.ScreenShare}
        pressed={sharing && !!state.copilotShare}
        held={!allowed && !sharing}
        disabled={state.phase !== 'connected' && !sharing}
        onClick={sharing ? call.stopAgentVisualShare : open}
      />
      {confirm && allowed && (
        <FormSheet
          title={t('featureUi.calls.visual.iosScreenTitle')}
          closeLabel={t('threadActions.cancel')}
          onClose={close}
        >
          <Box direction="Column" gap="400">
            <Box direction="Column" gap="200">
              <Text size="T400">{t('featureUi.calls.visual.iosViewOnly')}</Text>
              <PlainMediaDisclosure call={call} />
            </Box>
            <Box direction="Column" alignItems="Start" gap="200">
              <Text size="T400">{t('featureUi.calls.visual.iosAppDisclosure')}</Text>
              <KitButton
                tone="warning"
                className={css.WrapButton}
                onClick={(event) => start('ios_app', event)}
              >
                {t('featureUi.call.controls.startAppShare')}
              </KitButton>
            </Box>
            <Box direction="Column" alignItems="Start" gap="200">
              <Text size="T400">{t('featureUi.calls.visual.iosScreenDisclosure')}</Text>
              <KitButton
                tone="warning"
                className={css.WrapButton}
                onClick={(event) => start('ios_screen', event)}
              >
                {t('featureUi.call.controls.startEntireScreenShare')}
              </KitButton>
            </Box>
          </Box>
        </FormSheet>
      )}
    </>
  );
}

export function AgentCameraPreview({ call, state }: { call: RoomCall; state: CallState }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLVideoElement>(null);
  const { cameraPreview, cameraFacing, copilotShare } = state;
  useEffect(() => {
    const video = ref.current;
    if (!video || !cameraPreview) return undefined;
    video.srcObject = cameraPreview;
    return () => {
      video.srcObject = null;
    };
  }, [cameraPreview]);
  if (!cameraPreview) return null;
  return (
    <Box alignItems="Center" gap="200" wrap="Wrap">
      <video
        ref={ref}
        className={css.CameraPreview}
        aria-label={t('featureUi.calls.visual.preview')}
        autoPlay
        playsInline
        muted
      />
      {copilotShare && (cameraFacing === 'user' || cameraFacing === 'environment') && (
        <KitButton onClick={() => void call.flipAgentCamera()}>
          {t('featureUi.calls.visual.flip')}
        </KitButton>
      )}
    </Box>
  );
}
