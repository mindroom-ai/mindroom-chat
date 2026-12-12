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
import { loadEditableContent } from './longEdit';

export type EditableContent = {
  /** The latest content of the message, whole; missing until loaded or when it cannot be. */
  content?: Record<string, unknown>;
  failed: boolean;
};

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
  if (
    hasUndecryptedNewerEdit(eventId, mEvent, timelineSet, editedEvent) ||
    getPendingEdits(eventId, mEvent, timelineSet).some(
      (pending) => !editedEvent || isEventOrderedAfter(pending, editedEvent)
    )
  ) {
    return undefined;
  }
  return {
    content: getLatestMessageContent(mEvent, editedEvent),
    revisionId: editedEvent?.getId() ?? eventId,
  };
};

export const resolveEditableRevision = (room: Room, mEvent: MatrixEvent) =>
  resolveEditableRevisionState(room, mEvent)?.content;

/** The content the editor starts from: the latest edit or the message, with a long text whole. */
export const useEditableContent = (room: Room, mEvent: MatrixEvent): EditableContent => {
  const mx = useMatrixClient();
  const [editable, setEditable] = useState<EditableContent>({ failed: false });

  useEffect(() => {
    const latest = resolveEditableRevision(room, mEvent);
    if (!latest) {
      setEditable({ failed: true });
      return undefined;
    }
    let cancelled = false;
    // No cache owner: the editor only reads the text, usually already cached by the timeline.
    void loadEditableContent(latest, (source) => hydrateCachedLongText(mx, source))
      .catch(() => undefined)
      .then((content) => {
        if (!cancelled) setEditable({ content, failed: content === undefined });
      });
    return () => {
      cancelled = true;
    };
  }, [mx, room, mEvent]);

  return editable;
};
