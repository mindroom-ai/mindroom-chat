import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import { Icons, Text } from 'folds';
import { getSenderName } from '../../matrix/room';
import { NameWithUserId } from '../../matrix/NameWithUserId';
import { CallControl } from '../CallControls';
import { useActiveCall } from '../callStore';
import { callTranscriptionAtom, useHasCallTranscript } from './transcriptionState';
import { PauseControl, usePausedBy } from './PauseControl';
import { transcriptTitleKey, useCallTranscript } from './transcriptPanel';
import * as css from '../CallPanel.css';

/** How this device's call in `room` is transcribed; none in a call there that is not. */
const useRoomTranscription = (room: Room) => {
  const transcription = useAtomValue(callTranscriptionAtom);
  return transcription?.roomId === room.roomId ? transcription.status : undefined;
};

/**
 * Pause and Transcript in the call's controls, while MindRoom transcribes the call. In the
 * floating window Transcript is a switch that shows the transcript inside it; elsewhere it opens
 * the room's side panel. While MindRoom cannot be reached the window keeps showing what it read,
 * so its switch stays to hide it; there is nothing to pause then. A call with an agent has no
 * Pause: the agent must keep hearing it.
 */
export function TranscriptionControls({ room }: { room: Room }) {
  const { t } = useTranslation();
  const transcript = useCallTranscript(room.roomId);
  const status = useRoomTranscription(room);
  const pausable = useActiveCall()?.kind !== 'agent';
  const transcribing = status === 'transcribing';
  const hasCall = useHasCallTranscript(room.roomId);
  if (!transcribing && !(status === 'unavailable' && transcript.inWindow && hasCall)) return null;
  return (
    <>
      {transcribing && pausable && <PauseControl room={room} />}
      <CallControl
        label={t(transcriptTitleKey(transcribing))}
        icon={Icons.Message}
        pressed={transcript.inWindow ? transcript.shownInWindow : undefined}
        onClick={() => transcript.open(true)}
      />
    </>
  );
}

/**
 * The controls' line about the transcript: who paused it, or that transcripts are unavailable
 * while MindRoom cannot be reached (the call goes on). There, empty, while the call is
 * transcribed, so screen readers hear what it says next.
 */
export function TranscriptionStatus({ room }: { room: Room }) {
  const { t } = useTranslation();
  const status = useRoomTranscription(room);
  const pausedBy = usePausedBy(room);
  if (status !== 'transcribing' && status !== 'unavailable') return null;
  return (
    <div className={css.ControlsStatus} role="status">
      {status === 'unavailable' && (
        <Text as="span" size="T200" priority="300">
          {t('featureUi.calls.transcription.unavailable')}
        </Text>
      )}
      {status === 'transcribing' && pausedBy && (
        <span className={css.ControlsPaused}>
          <NameWithUserId
            name={getSenderName(room, pausedBy)}
            userId={pausedBy}
            text={(name) => t('featureUi.calls.transcription.pausedBy', { name })}
            size="T200"
          />
        </span>
      )}
    </div>
  );
}
