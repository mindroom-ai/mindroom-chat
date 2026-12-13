import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { useRoomEvent } from '../../event-store/cache/useRoomEvent';
import { getThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { revealDirectionControls } from '../../ui/directional';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import type { MessageReference } from '../useOpenMessage';

export function useSavedRow(room: Room, item: MessageReference) {
  const { t } = useTranslation();
  const threadId = item.thread_root_id;
  const timeline =
    (threadId && room.getThread(threadId)?.timelineSet) || room.getUnfilteredTimelineSet();
  const event = useRoomEvent(room, item.event_id, () => timeline.findEventById(item.event_id), {
    threadId: threadId ?? undefined,
  });
  if (event === undefined)
    return { preview: t('featureUi.savedMessages.loading'), accessible: false };
  if (event === null)
    return { preview: t('featureUi.savedMessages.fetchError'), accessible: false };
  if (event.isRedacted())
    return { preview: t('featureUi.savedMessages.redacted'), accessible: false };
  if (event.isBeingDecrypted())
    return { preview: t('featureUi.savedMessages.loading'), accessible: false };
  if (event.isDecryptionFailure() || event.getType() === 'm.room.encrypted') {
    return { preview: t('featureUi.savedMessages.undecryptable'), accessible: false };
  }
  const content = getLatestMessageContent(event, getEditedEvent(item.event_id, event, timeline));
  const preview = getThreadMessagePreviewText(content);
  return {
    preview: preview ? revealDirectionControls(preview) : t('featureUi.savedMessages.message'),
    accessible: true,
  };
}
