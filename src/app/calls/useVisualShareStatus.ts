import { useTranslation } from 'react-i18next';
import type { CallState } from './RoomCall';

const sources = {
  window: 'featureUi.calls.visual.window',
  display: 'featureUi.calls.visual.display',
  camera: 'featureUi.calls.visual.camera',
  ios_app: 'featureUi.calls.visual.iosApp',
  ios_screen: 'featureUi.calls.visual.iosScreen',
} as const;

export function useVisualShareStatus(state: CallState) {
  const { t } = useTranslation();
  const { copilotStatus, copilotShare, visualMode, visualSource } = state;
  const selecting = copilotStatus === 'selecting';
  const connecting = copilotStatus === 'publishing' || selecting;
  const paused = copilotStatus === 'camera-paused';
  if (!paused && !connecting && !copilotShare) return undefined;
  const source = visualSource ? t(sources[visualSource]) : undefined;
  const text = paused
    ? t('featureUi.calls.visual.cameraPaused')
    : source
      ? t(
          connecting
            ? 'featureUi.calls.visual.connecting'
            : visualMode === 'openai_live_video'
              ? 'featureUi.calls.visual.live'
              : 'featureUi.calls.visual.stills',
          { source }
        )
      : t(
          selecting
            ? 'featureUi.calls.panel.shareSelecting'
            : connecting
              ? 'featureUi.calls.panel.nativeScreenShareConnecting'
              : 'featureUi.calls.visual.screen'
        );
  const shortText = paused ? t('featureUi.calls.visual.cameraPausedShort') : undefined;
  const stopLabel = t(
    visualSource === 'camera'
      ? 'featureUi.call.controls.stopCamera'
      : visualSource === 'ios_app'
        ? 'featureUi.call.controls.stopAppShare'
        : visualSource === 'ios_screen'
          ? 'featureUi.call.controls.stopEntireScreenShare'
          : selecting
            ? 'featureUi.calls.panel.shareCancel'
            : 'featureUi.call.controls.stopScreenshare'
  );
  return { source, text, shortText, stopLabel };
}

export type VisualShareStatus = NonNullable<ReturnType<typeof useVisualShareStatus>>;
