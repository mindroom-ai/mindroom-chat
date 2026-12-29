import { RoomEvent, type Room, type RoomEventHandlerMap } from 'matrix-js-sdk';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Descendant } from 'slate';

type MessageEditStatus = 'editing' | 'saving' | 'failed';

export type MessageEditDraft = {
  document: { current?: { original: Descendant[]; value: Descendant[] } };
  status: MessageEditStatus;
  setStatus: (status: MessageEditStatus) => void;
  onDone: () => void;
};

/** Keep the active edit in the timeline, independent of which row draws its editor. */
export function useMessageEditDraft(room: Room) {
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
  useEffect(() => {
    if (!editingEventId || !editDraft) return undefined;
    const onRedaction: RoomEventHandlerMap[RoomEvent.Redaction] = (redaction) => {
      if (!redaction.status && redaction.getAssociatedId() === editingEventId) editDraft.onDone();
    };
    room.on(RoomEvent.Redaction, onRedaction);
    return () => {
      room.removeListener(RoomEvent.Redaction, onRedaction);
    };
  }, [editDraft, editingEventId, room]);
  return { editingEventId, setEditingEventId, editDraft };
}
