import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import { RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useJoinedRoom } from '../../matrix/hooks/useJoinedRoom';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import type { ForwardSourceRef } from '../../matrix/protocol/forwardSource';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { IsolatedText, isolateInSentence, revealDirectionControls } from '../../ui/directional';
import * as css from './ForwardSourceLabel.css';

export function ForwardSourceLabel({ source }: { source: ForwardSourceRef }) {
  const { t } = useTranslation();
  const room = useJoinedRoom(useMatrixClient(), source.room_id);
  const { navigateRoomThread, navigateRoomFocusEvent } = useRoomNavigate();
  const [, refresh] = useForceUpdate();
  const { event_id: eventId, thread_root_id: threadId } = source;
  useEffect(() => {
    if (!room) return undefined;
    const onRedaction = (event: MatrixEvent) => {
      if (event.getAssociatedId() === eventId) refresh();
    };
    const onKnownEvents = (_room: Room, ids: readonly string[]) => {
      if (ids.includes(eventId)) refresh();
    };
    room.on(RoomEvent.Name, refresh);
    room.on(RoomEvent.KnownEventsChanged, onKnownEvents);
    room.on(RoomEvent.Redaction, onRedaction);
    room.on(RoomEvent.RedactionCancelled, onRedaction);
    return () => {
      room.removeListener(RoomEvent.Name, refresh);
      room.removeListener(RoomEvent.KnownEventsChanged, onKnownEvents);
      room.removeListener(RoomEvent.Redaction, onRedaction);
      room.removeListener(RoomEvent.RedactionCancelled, onRedaction);
    };
  }, [room, eventId, refresh]);

  // Absence from local history is not evidence of a removal. Load history only on navigation.
  return (
    <Text as="div" size="T200" priority="300" className={css.Label} data-find-ignore="true">
      {room && !room.findEventById(eventId)?.isRedacted() ? (
        <button
          type="button"
          className={css.Link}
          onClick={(event) => {
            event.stopPropagation();
            if (!isJoinedRoom(room) || room.findEventById(eventId)?.isRedacted()) return;
            if (threadId) navigateRoomThread(room.roomId, threadId, eventId);
            else navigateRoomFocusEvent(room.roomId, eventId);
          }}
        >
          <span aria-hidden="true">↗ </span>
          <IsolatedText
            text={t('featureUi.forwardMessage.forwardedFrom', {
              room: isolateInSentence(revealDirectionControls(room.name || room.roomId)),
            })}
          />
        </button>
      ) : (
        t('featureUi.forwardMessage.forwardedMessage')
      )}
    </Text>
  );
}
