import type { IContent, MatrixEvent, Room } from 'matrix-js-sdk';
import { getEditedEvent } from '../../matrix/room';
import { isPinMessage } from '../../event-store/timeline/roomPinHistory';
import { isRecord } from '../../lib/isRecord';

/**
 * What a pin says, and whether that is an edit: the edited content the SDK applied, unless the
 * newest edit has no readable content yet (it is still being decrypted, or could not be), which
 * the SDK reads as an empty message; then the message as it was sent.
 */
export const getPinContent = (event: MatrixEvent): { content: IContent; edited: boolean } => {
  const edit = event.replacingEvent();
  if (!edit) return { content: event.getContent(), edited: false };
  if (isRecord(edit.getContent()['m.new_content'])) {
    return { content: event.getContent(), edited: true };
  }
  return { content: event.getOriginalContent(), edited: false };
};

/**
 * The decrypted copy of an encrypted pin when the room timeline holds one; a copy that is not
 * decrypted either is no stand-in, since it would read as an empty message.
 */
export const getLoadedDecryptedEvent = (room: Room, event: MatrixEvent) => {
  const eventId = event.getId();
  if (!eventId) return undefined;
  const timeline = room.getTimelineForEvent(eventId);
  const loaded = timeline?.getEvents().find((candidate) => candidate.getId() === eventId);
  if (!loaded || !timeline || loaded.getType() === 'm.room.encrypted') return undefined;
  return { event: loaded, timelineSet: timeline.getTimelineSet() };
};

/** A plain history preview uses the current readable edit, never a quoted fallback or HTML. */
export const getPinPreview = (
  room: Room,
  event: MatrixEvent | null | undefined,
  ignored: ReadonlySet<string>
) => {
  if (!event) return { kind: event === null ? 'unavailable' : 'loading' } as const;
  const id = event.getId();
  const sender = event.getSender();
  if (!id || !sender || ignored.has(sender) || event.getRoomId() !== room.roomId)
    return { kind: 'unavailable' } as const;
  const loaded =
    event.getType() === 'm.room.encrypted' ? getLoadedDecryptedEvent(room, event) : undefined;
  const shown = loaded?.event ?? event;
  if (event.isRedacted() || shown.isRedacted()) return { kind: 'deleted' } as const;
  if (!isPinMessage(shown)) return { kind: 'unavailable' } as const;
  const timeline =
    loaded?.timelineSet ??
    (shown.threadRootId ? room.getThread(shown.threadRootId)?.timelineSet : undefined) ??
    room.getUnfilteredTimelineSet();
  const edit = getEditedEvent(id, shown, timeline);
  const edited: unknown = edit?.getContent()['m.new_content'];
  return {
    kind: 'message',
    sender,
    content: isRecord(edited) ? edited : shown.getOriginalContent(),
  } as const;
};
