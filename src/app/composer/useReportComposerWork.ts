import { useContext, useLayoutEffect } from 'react';
import { atom, useStore } from 'jotai';
import { ConversationDraftViewContext } from '../navigation/conversationView';
import type { composerReplyDraftAtom, composerUploadItemsAtom } from './roomInputDrafts';

/** Reports work that would be lost if this view stepped away. Draft text survives. */
export function useReportComposerWork(
  reply: ReturnType<typeof composerReplyDraftAtom>,
  files: ReturnType<typeof composerUploadItemsAtom>,
  transientWork: boolean
) {
  const signal = useContext(ConversationDraftViewContext)?.composerWork;
  const store = useStore();
  useLayoutEffect(() => {
    if (!signal) return undefined;
    // Read the draft atoms at the point of stepping, even before React sees an upload start.
    const work = atom(
      (get) =>
        transientWork || !!get(reply) || get(files).length > 0 || get(files.pendingStaging) > 0
    );
    store.set(signal, work);
    return () => store.set(signal);
  }, [transientWork, files, reply, signal, store]);
}
