import { Button, Text } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { useLocation, useNavigate } from 'react-router-dom';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useJoinedRoom } from '../../matrix/hooks/useJoinedRoom';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import type { SavedMessage } from '../../messages/saved/savedMessages';
import { useIsMessageSavePending } from '../../messages/saved/useSavedMessages';
import { ROUTE_PARAM_SEGMENT, routeSegment } from '../../navigation/useRoomRouteParams';
import { getActivityRoomPath, withSearchParam } from '../../routes/pathUtils';
import { useActivitySelected } from '../../routes/useActivitySelected';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import * as css from '../ActivityList.css';
import { savedListStrings as strings } from './strings';
import { useSavedRow } from './useSavedRow';

function SavedPreview({
  room,
  item,
  onOpen,
}: {
  room: Room;
  item: SavedMessage;
  onOpen: () => void;
}) {
  const { preview, accessible } = useSavedRow(room, item);
  const content = (
    <>
      <Text as="span" size="T300" truncate {...ownDirectionLine}>
        {revealDirectionControls(room.name || room.roomId)}
      </Text>
      <Text as="span" size="T200" className={css.Preview} {...ownDirectionLine}>
        {preview}
      </Text>
    </>
  );
  return accessible ? (
    <button type="button" className={css.OpenButton} onClick={onOpen}>
      {content}
    </button>
  ) : (
    <div className={css.Body}>{content}</div>
  );
}

export function SavedRow({
  item,
  readOnly,
  onNavigate,
  onRemove,
}: {
  item: SavedMessage;
  readOnly: boolean;
  onNavigate?: () => void;
  onRemove: (item: SavedMessage) => void;
}) {
  const mx = useMatrixClient();
  const room = useJoinedRoom(mx, item.room_id);
  const pending = useIsMessageSavePending(item.event_id);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const inActivity = useActivitySelected();
  const open = () => {
    const roomSegment = getCanonicalAliasOrRoomId(mx, item.room_id);
    const path = getActivityRoomPath(roomSegment, item.event_id);
    const threadId = item.thread_root_id;
    const jump = () => {
      void navigate(
        withSearchParam(
          path,
          threadId && threadId !== item.event_id ? { threadId } : { focusEvent: '1' }
        )
      );
    };
    onNavigate?.();
    if (!inActivity || routeSegment(pathname, ROUTE_PARAM_SEGMENT.eventId) !== item.event_id) {
      jump();
      return;
    }
    // As with a pinned message, clear the permalink so the timeline handles the jump again.
    void navigate(getActivityRoomPath(roomSegment), { replace: true });
    requestAnimationFrame(jump);
  };
  return (
    <div role="listitem" className={css.Row}>
      <div className={css.Body}>
        {room ? (
          <SavedPreview room={room} item={item} onOpen={open} />
        ) : (
          <Text size="T200">{strings.unavailableRoom}</Text>
        )}
      </div>
      <Button
        size="300"
        variant="Secondary"
        fill="None"
        disabled={readOnly || pending}
        onClick={() => onRemove(item)}
      >
        <Text size="B300">{strings.remove}</Text>
      </Button>
    </div>
  );
}
