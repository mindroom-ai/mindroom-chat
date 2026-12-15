import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import { Text } from 'folds';
import { PanelHeaderControls } from '../../ui/panels/PanelFrame';
import { useActiveCall } from '../callStore';
import { LiveTranscriptBody } from './LiveTranscriptBody';
import { PauseControl } from './PauseControl';
import { transcriptPanelAtom, transcriptTitleKey } from './transcriptPanel';
import { useLiveTranscript, type LiveTranscriptView } from './useLiveTranscript';
import * as panelCss from '../CallPanel.css';

/** The panel reads the live call this often while it shows a call this device is not in. */
const READ_MS = 2_000;

/**
 * The live transcript of the room's call, in the room's side panel: a line saying the call is
 * transcribed, who is in it, and what each person said under their name, with the gaps. In the
 * conversation an agent call started from, it reads that call unless a row selected an external
 * call. Pause is in its header while it shows this device's call with people.
 */
export function LiveTranscriptPanel({ room, onClose }: { room: Room; onClose: () => void }) {
  const selection = useAtomValue(transcriptPanelAtom);
  const externalCallId = selection?.roomId === room.roomId ? selection.externalCallId : undefined;
  // Changing the selection starts a new reader, with neither lines nor a cursor from the old one.
  return (
    <RoomTranscript
      key={externalCallId === undefined ? undefined : JSON.stringify([room.roomId, externalCallId])}
      room={room}
      onClose={onClose}
      externalCallId={externalCallId}
    />
  );
}

function RoomTranscript({
  room,
  onClose,
  externalCallId,
}: {
  room: Room;
  onClose: () => void;
  externalCallId?: string;
}) {
  const { t } = useTranslation();
  const active = useActiveCall();
  const callRoom =
    externalCallId === undefined && active?.origin?.roomId === room.roomId
      ? active.call.room
      : room;
  // While the agent-specific reader is still waiting, do not fall back to the room's live call.
  const ownAgentCall =
    externalCallId === undefined &&
    active?.kind === 'agent' &&
    active.call.room.roomId === callRoom.roomId;
  const read = useLiveTranscript(callRoom, READ_MS, { externalCallId, reading: !ownAgentCall });
  const view: LiveTranscriptView =
    ownAgentCall && !read.ownCall
      ? {
          state: read.serverKnown ? 'loading' : 'not-transcribed',
          ownCall: false,
          serverKnown: read.serverKnown,
        }
      : read;
  const { state } = view;
  const pausable = view.ownCall && active?.kind !== 'agent';
  const call = view.live?.call;
  const nativeCall = call?.source === 'external' ? undefined : call;
  const title = t(transcriptTitleKey(externalCallId === undefined || (state === 'live' && !!call)));

  return (
    <section className={panelCss.Panel} aria-label={title} data-testid="live-transcript-panel">
      <header className={panelCss.Header}>
        <div className={panelCss.HeaderTitle}>
          <Text as="h2" size="H4" truncate>
            {title}
          </Text>
          {nativeCall && (
            <Text size="T200" priority="300" truncate>
              {t('featureUi.calls.panel.inCall', { count: nativeCall.members.length })}
            </Text>
          )}
        </div>
        <PanelHeaderControls
          onClose={onClose}
          closeLabel={t('featureUi.calls.transcript.close')}
        >
          {pausable && state === 'live' && nativeCall && <PauseControl room={room} small />}
        </PanelHeaderControls>
      </header>
      <LiveTranscriptBody room={callRoom} view={view} className={panelCss.Body} />
    </section>
  );
}
