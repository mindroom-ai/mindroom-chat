import { Button, Text } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { useNavigate } from 'react-router-dom';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useJoinedRoom } from '../../matrix/hooks/useJoinedRoom';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import type { SavedMessage } from '../../messages/saved/savedMessages';
import { useIsMessageSavePending } from '../../messages/saved/useSavedMessages';
import { getActivityRoomPath, withSearchParam } from '../../routes/pathUtils';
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
  const open = () => {
    const path = getActivityRoomPath(getCanonicalAliasOrRoomId(mx, item.room_id), item.event_id);
    void navigate(withSearchParam(path, { threadId: item.thread_root_id }));
    onNavigate?.();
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
