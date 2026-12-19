import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { KitButton } from '../../ui/kit/Button';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useJoinedRoom } from '../../matrix/hooks/useJoinedRoom';
import type { SavedMessage } from '../../messages/saved/savedMessages';
import { useIsMessageSavePending } from '../../messages/saved/useSavedMessages';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { useOpenMessage, type MessageReference } from '../useOpenMessage';
import * as css from '../ActivityList.css';
import { useSavedRow } from './useSavedRow';

function SavedPreview({
  room,
  item,
  onOpen,
}: {
  room: Room;
  item: MessageReference;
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
    // eslint-disable-next-line mindroom/no-raw-button -- The saved preview fills the Activity row without absorbing the sibling actions.
    <button type="button" className={css.OpenButton} onClick={onOpen}>
      {content}
    </button>
  ) : (
    <div className={css.Body}>{content}</div>
  );
}

export function MessageReferencePreview({
  item,
  onNavigate,
}: {
  item: MessageReference;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const room = useJoinedRoom(mx, item.room_id);
  const open = useOpenMessage(item, onNavigate);
  return (
    <div className={css.Body}>
      {room ? (
        <SavedPreview room={room} item={item} onOpen={open} />
      ) : (
        <Text size="T200">{t('featureUi.savedMessages.unavailableRoom')}</Text>
      )}
    </div>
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
  const { t } = useTranslation();
  const pending = useIsMessageSavePending(item.event_id);
  return (
    <div role="listitem" className={css.Row}>
      <MessageReferencePreview item={item} onNavigate={onNavigate} />
      <KitButton fill="None" disabled={readOnly || pending} onClick={() => onRemove(item)}>
        <Text as="span" size="B300">
          {t('featureUi.savedMessages.remove')}
        </Text>
      </KitButton>
    </div>
  );
}
