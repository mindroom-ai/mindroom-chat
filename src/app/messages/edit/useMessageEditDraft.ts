import { useCallback, useMemo, useState } from 'react';
import type { Descendant } from 'slate';

export type MessageEditStatus = 'editing' | 'saving' | 'failed';

export type MessageEditDraft = {
  document: { current?: { original: Descendant[]; value: Descendant[] } };
  status: MessageEditStatus;
  setStatus: (status: MessageEditStatus) => void;
  onDone: () => void;
};

/** Keep the active edit in the timeline, independent of which row draws its editor. */
export function useMessageEditDraft() {
  const [edit, setEdit] = useState<
    Pick<MessageEditDraft, 'document' | 'status'> & { eventId: string }
  >();
  const setEditingEventId = useCallback((eventId?: string) => {
    setEdit((current) => {
      if (eventId === undefined) return undefined;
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
  return { editingEventId: edit?.eventId, setEditingEventId, editDraft };
}
