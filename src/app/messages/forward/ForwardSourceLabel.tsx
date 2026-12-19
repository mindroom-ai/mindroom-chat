import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, type NavigateOptions } from 'react-router-dom';
import { Text } from 'folds';
import { MatrixEventEvent, RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useJoinedRoom } from '../../matrix/hooks/useJoinedRoom';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import type { ForwardSourceRef } from '../../matrix/protocol/forwardSource';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { useRouteParam } from '../../navigation/useRoomRouteParams';
import { IsolatedText, revealDirectionControls } from '../../ui/directional';
import * as css from './ForwardSourceLabel.css';

export function ForwardSourceLabel({ source }: { source: ForwardSourceRef }) {
  const { t } = useTranslation();
  const room = useJoinedRoom(useMatrixClient(), source.room_id);
  const { navigateRoom, navigateRoomThread, navigateRoomFocusEvent } = useRoomNavigate();
  const routedEventId = useRouteParam('eventId');
  const location = useLocation();
  const [, refresh] = useForceUpdate();
  const { event_id: eventId, thread_root_id: threadId } = source;
  const sourceEvent = room?.findEventById(eventId);
  useEffect(() => {
    if (!room) return undefined;
    let mounted = true;
    // BeforeRedaction fires before the event is mutated, even for cache revisions.
    const refreshAfterRedaction = () =>
      queueMicrotask(() => {
        if (mounted) refresh();
      });
    const onTimeline = (event: MatrixEvent) => {
      if (event.getId() === eventId) refresh();
    };
    const onRedaction = (event: MatrixEvent) => {
      if (event.getAssociatedId() === eventId) refresh();
    };
    const onKnownEvents = (_room: Room, ids: readonly string[]) => {
      if (ids.includes(eventId)) refresh();
    };
    sourceEvent?.on(MatrixEventEvent.BeforeRedaction, refreshAfterRedaction);
    room.on(RoomEvent.Timeline, onTimeline);
    room.on(RoomEvent.Name, refresh);
    room.on(RoomEvent.KnownEventsChanged, onKnownEvents);
    room.on(RoomEvent.Redaction, onRedaction);
    room.on(RoomEvent.RedactionCancelled, onRedaction);
    return () => {
      mounted = false;
      sourceEvent?.removeListener(MatrixEventEvent.BeforeRedaction, refreshAfterRedaction);
      room.removeListener(RoomEvent.Timeline, onTimeline);
      room.removeListener(RoomEvent.Name, refresh);
      room.removeListener(RoomEvent.KnownEventsChanged, onKnownEvents);
      room.removeListener(RoomEvent.Redaction, onRedaction);
      room.removeListener(RoomEvent.RedactionCancelled, onRedaction);
    };
  }, [room, sourceEvent, eventId, refresh]);

  // Absence from local history is not evidence of a removal. Load history only on navigation.
  return (
    <Text as="div" size="T200" priority="300" className={css.Label} data-find-ignore="true">
      {room && !sourceEvent?.isRedacted() ? (
        // eslint-disable-next-line mindroom/no-raw-button -- The inline source icon and bidi text share a target that isolates message activation.
        <button
          type="button"
          className={css.Link}
          onClick={(event) => {
            event.stopPropagation();
            if (!isJoinedRoom(room) || room.findEventById(eventId)?.isRedacted()) return;
            const open = (opts?: NavigateOptions) => {
              if (threadId)
                navigateRoomThread(room.roomId, threadId, eventId, {
                  ...opts,
                  preserveOverviewOrigin: true,
                });
              else navigateRoomFocusEvent(room.roomId, eventId, opts);
            };
            const params =
              routedEventId === eventId ? new URLSearchParams(location.search) : undefined;
            const alreadyFocused =
              params &&
              (threadId
                ? params.get('threadId') === threadId
                : !params.has('threadId') && params.get('focusEvent') === '1');
            if (!alreadyFocused) {
              open();
              return;
            }
            // The timeline only acts on a changed event ID. Clear it without leaving the thread
            // or changing where Back returns, then restore the permalink on the next frame.
            const state: unknown = location.state;
            const replace = { replace: true, state };
            if (threadId)
              navigateRoomThread(room.roomId, threadId, undefined, {
                ...replace,
                preserveOverviewOrigin: true,
              });
            else navigateRoom(room.roomId, undefined, replace);
            requestAnimationFrame(() => open(replace));
          }}
        >
          <span aria-hidden="true">↗ </span>
          <IsolatedText
            text={t('featureUi.forwardMessage.forwardedFrom', {
              room: revealDirectionControls(room.name || room.roomId),
            })}
          />
        </button>
      ) : (
        t('featureUi.forwardMessage.forwardedMessage')
      )}
    </Text>
  );
}
