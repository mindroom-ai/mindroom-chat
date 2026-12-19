import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import { useAtom } from 'jotai';
import {
  cycleVoicePlaybackRate,
  formatVoicePlaybackRate,
  voiceMessagePlaybackRateAtom,
} from '../../../preferences/voiceMessageSettings';
import * as css from './VoicePlaybackRateButton.css';

export function VoicePlaybackRateButton() {
  const { t } = useTranslation();
  const [rate, setRate] = useAtom(voiceMessagePlaybackRateAtom);
  const label = formatVoicePlaybackRate(rate);

  return (
    // eslint-disable-next-line mindroom/no-raw-button -- Playback speed fits the fixed transport slot as its rate label changes.
    <button
      className={css.Button}
      type="button"
      aria-label={t('sharedUi.voicePlaybackRateButton.playbackSpeedCurrentlyValue1ClickToCycle', {
        value1: label,
      })}
      onClick={() => setRate(cycleVoicePlaybackRate(rate))}
    >
      <Text as="span" className={css.Label} size="B300">
        {label}
      </Text>
    </button>
  );
}
