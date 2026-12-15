import type { IContent, MatrixEvent, Room } from 'matrix-js-sdk';
import { getEditedEvent, isReadableEdit } from '../../matrix/room';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { isPinMessage } from '../../event-store/timeline/roomPinHistory';
import { observedRoomEvent, type RoomEventObservation } from '../../event-store/cache/useRoomEvent';
import { isRecord } from '../../lib/isRecord';

/**
 * What a pin says, and whether that is an edit: the edited content the SDK applied, unless the
 * newest edit has no readable content yet (it is still being decrypted, or could not be), which
 * the SDK reads as an empty message; then the message as it was sent.
 */
export const getPinContent = (
  event: MatrixEvent,
  edit = event.replacingEvent()
): { content: IContent; edited: boolean } => {
  const replacement: unknown = edit?.getContent()['m.new_content'];
  return isRecord(replacement)
    ? { content: replacement, edited: true }
    : { content: event.getOriginalContent(), edited: false };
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

/** Resolve the pin menu's local original and its latest readable edit. */
export const readPinRevision = (room: Room, event: MatrixEvent) => {
  const loaded =
    event.getType() === 'm.room.encrypted' ? getLoadedDecryptedEvent(room, event) : undefined;
  const shown = loaded?.event ?? event;
  const id = shown.getId() ?? '';
  const redacted = event.isRedacted() || shown.isRedacted() || isKnownRedactedEventId(room, id);
  if (redacted) return { shown, redacted, content: {}, edit: undefined };
  const timeline =
    loaded?.timelineSet ??
    (shown.threadRootId ? room.getThread(shown.threadRootId)?.timelineSet : undefined) ??
    room.getUnfilteredTimelineSet();
  const latest = getEditedEvent(id, shown, timeline);
  const editId = latest?.getId();
  const edit = editId && !isKnownRedactedEventId(room, editId) ? latest : undefined;
  const { content } = getPinContent(shown, edit ?? null);
  return { shown, redacted, content, edit };
};

/** The sender of an eligible history target, without reading its body or edits. */
export const getEligiblePinSender = (
  room: Room,
  event: MatrixEvent,
  ignored: ReadonlySet<string>
): string | undefined => {
  const sender = event.getSender();
  if (!sender || ignored.has(sender) || event.getRoomId() !== room.roomId || !isPinMessage(event))
    return undefined;
  return sender;
};

/** A history preview never renders HTML, links or the bodies of other state events. */
export const getPinPreview = (
  room: Room,
  observation: RoomEventObservation | null | undefined,
  ignored: ReadonlySet<string>
) => {
  const event = observedRoomEvent(observation);
  if (!event) return { kind: observation === null ? 'unavailable' : 'loading' } as const;
  const sender = getEligiblePinSender(room, event, ignored);
  if (!sender) return { kind: 'unavailable' } as const;
  const id = event.getId() ?? '';
  if (event.isRedacted() || isKnownRedactedEventId(room, id)) return { kind: 'deleted' } as const;
  if (observation !== event) return { kind: 'message', sender, content: {} } as const;
  // The detached event carries only server-checked content, never a retained sync edit's body.
  let edit = getAppliedEdit(event);
  const editId = edit?.getId();
  if (!editId || edit?.isRedacted() || isKnownRedactedEventId(room, editId)) edit = null;
  if (edit && !isReadableEdit(edit))
    return { kind: 'message', sender, content: {} } as const;
  const { content } = getPinContent(event, edit);
  return { kind: 'message', sender, content } as const;
};
