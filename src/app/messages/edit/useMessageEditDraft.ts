import { RoomEvent, type MatrixEvent, type Room, type RoomEventHandlerMap } from 'matrix-js-sdk';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Descendant } from 'slate';

type MessageEditStatus = 'editing' | 'saving' | 'failed';

export type MessageEditDraft = {
  document: { current?: { original: Descendant[]; value: Descendant[] } };
  status: MessageEditStatus;
  setStatus: (status: MessageEditStatus) => void;
  onDone: () => void;
};

const openEdits = new Set<MessageEditDraft['document']>();
export const hasOpenMessageEdits = () => openEdits.size > 0;

/** Keep the active edit in the timeline, independent of which row draws its editor. */
export function useMessageEditDraft(room: Room, timelineEvents?: readonly MatrixEvent[]) {
  const [edit, setEdit] = useState<
    Pick<MessageEditDraft, 'document' | 'status'> & { eventId: string }
  >();
  const setEditingEventId = useCallback((eventId: string) => {
    setEdit((current) => {
      if (current?.eventId === eventId) return current;
      return { eventId, document: {}, status: 'editing' };
    });
  }, []);
  const editDraft = useMemo<MessageEditDraft | undefined>(() => {
    if (!edit) return undefined;
    const { document, status } = edit;
    return {
      document,
      status,
      // An async save from an earlier edit must not change a later session.
      setStatus: (next) =>
        setEdit((current) =>
          current?.document === document ? { ...current, status: next } : current
        ),
      onDone: () => setEdit((current) => (current?.document === document ? undefined : current)),
    };
  }, [edit]);
  const editingEventId = edit?.eventId;
  const editedEvent = useMemo(
    () =>
      editingEventId
        ? timelineEvents?.find((event) => event.getId() === editingEventId)
        : undefined,
    [editingEventId, timelineEvents]
  );
  // Cache-only deletions can replace or prune the loaded event without a room notice.
  const confirmedDeletion = editedEvent?.isRedacted() && !editedEvent.localRedactionEvent();
  useEffect(() => {
    if (!editingEventId || !editDraft) return undefined;
    if (confirmedDeletion) {
      editDraft.onDone();
      return undefined;
    }
    const onRedaction: RoomEventHandlerMap[RoomEvent.Redaction] = (redaction) => {
      if (!redaction.status && redaction.getAssociatedId() === editingEventId) editDraft.onDone();
    };
    openEdits.add(editDraft.document);
    room.on(RoomEvent.Redaction, onRedaction);
    return () => {
      openEdits.delete(editDraft.document);
      room.removeListener(RoomEvent.Redaction, onRedaction);
    };
  }, [confirmedDeletion, editDraft, editingEventId, room]);
  return { editingEventId, setEditingEventId, editDraft };
}
