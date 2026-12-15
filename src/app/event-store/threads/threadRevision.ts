import { MatrixEvent, type EventTimelineSet, type Room } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import { getSerializedReplacementEventId } from '../../matrix/editEvent';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import {
  compareReplacementRevision,
  getReplacementRevision,
  isKnownRedactedEventId,
  type ReplacementRevision,
} from '../../matrix/eventRevision';
import { collectMessageEdits, isReadableEdit, resolveMessageEdits } from '../../matrix/room';
import { hasLikelyIncompleteStreamingBody } from './threadEditBackfill';
import { getEventPreviewContent } from './threadUtils';
import { resolveThreadPreview, type ThreadPreviewLocalization } from './threadMessagePreview';

export const mentionsViewer = (content: unknown, userId: string): boolean => {
  if (!isRecord(content)) return false;
  const edited = content['m.new_content'];
  const mentions = (isRecord(edited) ? edited : content)['m.mentions'];
  return (
    isRecord(mentions) && Array.isArray(mentions.user_ids) && mentions.user_ids.includes(userId)
  );
};

/** The activity of a reply and the revision of its text are different clocks. */
export type ThreadSource = {
  eventId: string;
  edit?: ReplacementRevision;
  ts?: number;
  encrypted?: boolean;
  /** Failed decryption is a display hint, not a readable revision. */
  unreadable?: true;
  senderId?: string;
  mentionsViewer?: boolean;
  text?: string;
  localization?: ThreadPreviewLocalization;
};

/** Only confirmed tombstone IDs survive a page read. Raw edits stay in this pass. */
export type ThreadRevisionPage = {
  removed?: readonly string[];
  redacted?: ReadonlySet<string>;
  missingEdits?: readonly ReplacementRevision[];
  acceptsEdit?: (edit: MatrixEvent) => boolean;
  edits?: ReadonlyMap<string, ReadonlySet<MatrixEvent>>;
};

export const isThreadEventRemoved = (room: Room, id: string, page?: ThreadRevisionPage) =>
  page?.removed?.includes(id) || page?.redacted?.has(id) || isKnownRedactedEventId(room, id);

// Textless originals can identify a renderer, but only edits can clear an earlier preview.
export const isPreviewFallback = (source: ThreadSource) => !source.text && !source.edit;

// An edit supersedes the original. Between two edits or two original copies,
// a completed preview (including a deliberate clear) repairs a streaming placeholder.
const comparePreviewRevision = (incoming: ThreadSource, current: ThreadSource) => {
  if (!!incoming.edit !== !!current.edit) return incoming.edit ? 1 : -1;
  if (!isPreviewFallback(incoming) && !isPreviewFallback(current)) {
    const streaming = hasLikelyIncompleteStreamingBody(incoming.text);
    if (streaming !== hasLikelyIncompleteStreamingBody(current.text)) return streaming ? -1 : 1;
  }
  return compareReplacementRevision(incoming.edit, current.edit);
};

/** Compare observations of one event by edit, distinct replies by their activity. */
export const mergeThreadSources = (
  room: Room,
  current?: ThreadSource,
  incoming?: ThreadSource,
  page?: ThreadRevisionPage
): ThreadSource | undefined => {
  const usable = (source?: ThreadSource) =>
    source &&
    !isThreadEventRemoved(room, source.eventId, page) &&
    (!source.edit || !isThreadEventRemoved(room, source.edit.eventId, page));
  if (!current || !usable(current)) return usable(incoming) ? incoming : undefined;
  if (!incoming || !usable(incoming)) return current;
  const same = current.eventId === incoming.eventId;
  if (same && current.senderId && incoming.senderId !== current.senderId) return current;
  const fallback = isPreviewFallback(current);
  if (fallback !== isPreviewFallback(incoming)) return fallback ? incoming : current;
  if (!same) return (incoming.ts ?? 0) > (current.ts ?? 0) ? incoming : current;
  if (current.unreadable) return incoming;
  const order = comparePreviewRevision(incoming, current);
  // A saved preview can tie the page that produced it without its per-event mention evidence.
  if (order === 0 && current.mentionsViewer === undefined && incoming.mentionsViewer !== undefined)
    return incoming;
  return order > 0 ? incoming : current;
};

export const threadEditRevision = (
  room: Room,
  id: string,
  sender: string | undefined,
  edit: MatrixEvent,
  type = 'm.room.message',
  page?: ThreadRevisionPage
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
    !isThreadEventRemoved(room, revision.eventId, page) &&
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
  timeline?: Pick<EventTimelineSet, 'relations'>,
  page?: ThreadRevisionPage
): ThreadRevision | undefined => {
  if (!id || isThreadEventRemoved(room, id, page)) return undefined;
  let best: ThreadRevision | undefined =
    saved?.eventId === id && (!saved.edit || !isThreadEventRemoved(room, saved.edit.eventId, page))
      ? { source: saved }
      : undefined;
  const observe = (event: MatrixEvent, edits: MatrixEvent[]) => {
    const { shown, content } = edits.length
      ? resolveMessageEdits(event, edits)
      : {
          shown: undefined,
          content:
            event instanceof MatrixEvent
              ? event.getOriginalContent()
              : (getEventPreviewContent(event) ?? undefined),
        };
    const edit = getReplacementRevision(event.getSender(), shown?.event);
    const candidate = {
      event,
      shown,
      content,
      source: {
        eventId: id,
        edit,
        senderId: event.getSender?.(),
        mentionsViewer: content && mentionsViewer(content, room.myUserId),
        encrypted: !!event.isEncrypted?.() || edits.some((edit) => edit.isEncrypted()),
      },
    };
    if (best) {
      const order = comparePreviewRevision(
        threadPreviewSource(candidate),
        threadPreviewSource(best)
      );
      if (order < 0 || (order === 0 && best.event)) return;
    }
    best = candidate;
  };
  for (const event of copies) {
    if (event?.getId?.() !== id || event === best?.event || isUnreadableYet(event)) continue;
    if (event.isRedacted?.()) return undefined;
    if (room.roomId && event.getRoomId?.() && event.getRoomId() !== room.roomId) continue;
    const sender = best?.source.senderId;
    if (sender && event.getSender?.() !== sender) continue;
    const candidates =
      event instanceof MatrixEvent
        ? collectMessageEdits(id, event, timeline, getSyncedEdit(id, room.client))
        : [];
    const detached = page?.edits?.get(id);
    if (detached) candidates.push(...detached);
    const edits = candidates.filter(
      (edit) =>
        (!page?.acceptsEdit || page.acceptsEdit(edit)) &&
        threadEditRevision(room, id, event.getSender(), edit, event.getType(), page)
    );
    observe(event, edits);
    // Sync or timeline relations can mask a copy's completed edit. Keep the copy's
    // own observation in the same comparison, never the unedited original.
    if (
      edits.length > 1 &&
      event instanceof MatrixEvent &&
      edits.some((edit) => edit.getId() !== edits[0]?.getId())
    ) {
      const bundled = getSerializedReplacementEventId(event);
      const own = edits.filter(
        (edit) => edit === event.replacingEvent() || edit.getId() === bundled || detached?.has(edit)
      );
      if (own.length && own.length < edits.length) observe(event, own);
    }
  }
  // A known newer edit whose body was released cannot license displaying an older body.
  if (page?.missingEdits?.some((edit) => compareReplacementRevision(edit, best?.source.edit) > 0))
    return undefined;
  return best;
};

/** Only the small, value-only result travels with the card or into the checkpoint. */
export const threadPreviewSource = ({ source, event, content }: ThreadRevision): ThreadSource =>
  event ? { ...source, ...resolveThreadPreview(content) } : source;
