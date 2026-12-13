import { MatrixEvent, type EventTimelineSet, type Room } from 'matrix-js-sdk';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import {
  compareReplacementRevision,
  getReplacementRevision,
  isKnownRedactedEventId,
  type ReplacementRevision,
} from '../../matrix/eventRevision';
import { collectMessageEdits, isReadableEdit, resolveMessageEdits } from '../../matrix/room';
import { resolveThreadPreview, type ThreadPreviewLocalization } from './threadMessagePreview';

/** The activity of a reply and the revision of its text are different clocks. */
export type ThreadSource = {
  eventId: string;
  edit?: ReplacementRevision;
  ts?: number;
  encrypted?: boolean;
  senderId?: string;
  text?: string;
  localization?: ThreadPreviewLocalization;
};

export const threadEditRevision = (
  room: Room,
  id: string,
  sender: string | undefined,
  edit: MatrixEvent,
  type = 'm.room.message'
) => {
  const revision = getReplacementRevision(sender, edit.event);
  const target = edit.getRelation();
  if (
    revision &&
    target?.rel_type === 'm.replace' &&
    target.event_id === id &&
    edit.getType() === type &&
    (!room.roomId || !edit.getRoomId() || edit.getRoomId() === room.roomId) &&
    !edit.isRedacted() &&
    !isKnownRedactedEventId(room, revision.eventId) &&
    isReadableEdit(edit)
  )
    return revision;
  return undefined;
};

export type ThreadRevision = {
  source: ThreadSource;
  event?: MatrixEvent;
  shown?: MatrixEvent;
  content?: Record<string, unknown>;
};

/** Resolve one ID, not the newest reply. Ties prefer a readable event over saved text, then
 * the first copy (normally the timeline). Never put a detached edit on an SDK event. */
export const resolveThreadRevision = (
  room: Room,
  id: string,
  copies: readonly (MatrixEvent | undefined | null)[],
  saved?: ThreadSource,
  timeline?: EventTimelineSet
): ThreadRevision | undefined => {
  if (isKnownRedactedEventId(room, id)) return undefined;
  let best: ThreadRevision | undefined;
  for (const event of copies) {
    if (event?.getId?.() !== id || event === best?.event || isUnreadableYet(event)) continue;
    if (event.isRedacted?.()) return undefined;
    if (room.roomId && event.getRoomId?.() && event.getRoomId() !== room.roomId) continue;
    const sender = best?.source.senderId ?? saved?.senderId;
    if (sender && event.getSender?.() !== sender) continue;
    const edits = event instanceof MatrixEvent
      ? collectMessageEdits(id, event, timeline, getSyncedEdit(id, room.client)).filter((edit) =>
          threadEditRevision(room, id, event.getSender(), edit, event.getType())
        )
      : [];
    const { shown, content } = edits.length
      ? resolveMessageEdits(event, edits)
      : { shown: undefined, content: event.getOriginalContent?.() ?? event.getContent?.() };
    const edit = getReplacementRevision(event.getSender(), shown?.event);
    if (best && compareReplacementRevision(edit, best.source.edit) <= 0) continue;
    best = {
      event,
      shown,
      content,
      source: {
        eventId: id,
        edit,
        senderId: event.getSender?.(),
        encrypted: !!event.isEncrypted?.() || edits.some((edit) => edit.isEncrypted()),
      },
    };
  }
  if (saved && (!best || compareReplacementRevision(saved.edit, best.source.edit) > 0))
    return { source: saved };
  return best;
};

/** Only the small, value-only result travels with the card or into the checkpoint. */
export const threadPreviewSource = ({ source, event, content }: ThreadRevision): ThreadSource =>
  event ? { ...source, ...resolveThreadPreview(content) } : source;
