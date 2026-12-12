import type { Room } from 'matrix-js-sdk';
import { useRoomEvent } from '../../event-store/cache/useRoomEvent';
import { getThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { revealDirectionControls } from '../../ui/directional';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import type { SavedMessage } from '../../messages/saved/savedMessages';
import { savedListStrings as strings } from './strings';

export function useSavedRow(
  room: Room,
  item: Pick<SavedMessage, 'event_id'> & { thread_root_id?: string | null }
) {
  const threadId = item.thread_root_id;
  const timeline =
    (threadId && room.getThread(threadId)?.timelineSet) || room.getUnfilteredTimelineSet();
  const event = useRoomEvent(room, item.event_id, () => timeline.findEventById(item.event_id), {
    threadId: threadId ?? undefined,
  });
  if (event === undefined) return { preview: strings.loading, accessible: false };
  if (event === null) return { preview: strings.fetchError, accessible: false };
  if (event.isRedacted()) return { preview: strings.redacted, accessible: false };
  if (event.isBeingDecrypted()) return { preview: strings.loading, accessible: false };
  if (event.isDecryptionFailure() || event.getType() === 'm.room.encrypted') {
    return { preview: strings.undecryptable, accessible: false };
  }
  const content = getLatestMessageContent(event, getEditedEvent(item.event_id, event, timeline));
  const preview = getThreadMessagePreviewText(content);
  return {
    preview: preview ? revealDirectionControls(preview) : strings.message,
    accessible: true,
  };
}
