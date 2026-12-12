import { useEffect, useState } from 'react';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  getEditedEvent,
  getLatestMessageContent,
  getPendingEdits,
  hasUndecryptedNewerEdit,
  isEventOrderedAfter,
} from '../../matrix/room';
import { hydrateCachedLongText } from '../../event-store/cache/attachmentRepository';
import { isEditableMediaContent } from './canEditMessageEvent';
import { loadEditableContent } from './longEdit';

export type EditableRevision = {
  event: MatrixEvent;
  id: string;
  txnId?: string;
};

/** An acknowledgment can mutate the local echo in place or replace it with a synced event. */
export const isSameEditableRevision = (
  opened: EditableRevision,
  current: EditableRevision
): boolean =>
  opened.id === current.id ||
  opened.event === current.event ||
  opened.event.getId?.() === current.id ||
  Boolean(opened.txnId && opened.txnId === current.txnId);

/** The latest content of the message, whole, once loaded. */
export type EditableContent =
  | { content?: undefined; failed: boolean }
  | { content: Record<string, unknown>; revision: EditableRevision; failed: false };

/** Read revisions both on editor open and immediately before a media save. */
export const resolveEditableRevisionState = (room: Room, mEvent: MatrixEvent) => {
  const eventId = mEvent.getId();
  if (!eventId || mEvent.isRedacted()) return undefined;
  const threadId =
    mEvent.threadRootId && mEvent.threadRootId !== eventId ? mEvent.threadRootId : undefined;
  const timelineSet =
    (threadId ? room.getThread(threadId)?.getUnfilteredTimelineSet() : undefined) ??
    // The SDK can also return the thread timeline for a root via getTimelineForEvent.
    (mEvent.isThreadRoot ? undefined : room.getTimelineForEvent(eventId)?.getTimelineSet()) ??
    room.getUnfilteredTimelineSet();
  const editedEvent = getEditedEvent(eventId, mEvent, timelineSet);
  const content = getLatestMessageContent(mEvent, editedEvent);
  if (
    (isEditableMediaContent(content) || isEditableMediaContent(mEvent.getOriginalContent())) &&
    (hasUndecryptedNewerEdit(eventId, mEvent, timelineSet, editedEvent) ||
      getPendingEdits(eventId, mEvent, timelineSet).some(
        (pending) => !editedEvent || isEventOrderedAfter(pending, editedEvent)
      ))
  ) {
    return undefined;
  }
  const event = editedEvent ?? mEvent;
  const revision: EditableRevision = {
    event,
    id: event.getId() ?? eventId,
    txnId: event.getTxnId?.() ?? event.getUnsigned?.()?.transaction_id,
  };
  return { content, revision };
};

/** The content the editor starts from: the latest edit or the message, with a long text whole. */
export const useEditableContent = (room: Room, mEvent: MatrixEvent): EditableContent => {
  const mx = useMatrixClient();
  const [editable, setEditable] = useState<EditableContent>({ failed: false });

  useEffect(() => {
    const latest = resolveEditableRevisionState(room, mEvent);
    if (!latest) {
      setEditable({ failed: true });
      return undefined;
    }
    let cancelled = false;
    // No cache owner: the editor only reads the text, usually already cached by the timeline.
    void loadEditableContent(latest.content, (source) => hydrateCachedLongText(mx, source))
      .catch(() => undefined)
      .then((content) => {
        if (!cancelled) {
          setEditable(
            content ? { content, revision: latest.revision, failed: false } : { failed: true }
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [mx, room, mEvent]);

  return editable;
};
