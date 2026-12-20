import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Icons, Text } from 'folds';
import { FormSheet } from '../ui/kit/FormSheet';
import { KitButton } from '../ui/kit/Button';
import { CallControl } from './CallControls';
import type { CallState, RoomCall } from './RoomCall';
import * as css from './CallPanel.css';

/** The same toolbar position as a human call, but this camera needs separate consent. */
export function AgentCameraControl({ call, state }: { call: RoomCall; state: CallState }) {
  const { t } = useTranslation();
  const [confirm, setConfirm] = useState(false);
  const sharing = state.visualSource === 'camera';
  const allowed = !!state.agentCameraAvailable;
  useEffect(() => {
    if (!confirm) return undefined;
    return call.subscribe(() => {
      if (!call.getState().agentCameraAvailable) setConfirm(false);
    });
  }, [call, confirm]);
  const close = () => setConfirm(false);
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
          else setConfirm(true);
        }}
      />
      {confirm && allowed && (
        <FormSheet
          title={t('featureUi.calls.visual.confirmTitle')}
          closeLabel={t('threadActions.cancel')}
          onClose={close}
          footer={
            <KitButton
              tone="warning"
              onClick={(event) => {
                close();
                void call.startAgentCamera(event.nativeEvent);
              }}
            >
              {t('featureUi.calls.visual.confirm')}
            </KitButton>
          }
        >
          <Text size="T400">{t('featureUi.calls.visual.disclosure')}</Text>
          {!call.room.hasEncryptionStateEvent() && (
            <Text size="T400">{t('featureUi.calls.visual.plain')}</Text>
          )}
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
