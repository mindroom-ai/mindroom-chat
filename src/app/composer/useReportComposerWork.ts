import { useContext, useLayoutEffect } from 'react';
import { atom, useStore } from 'jotai';
import {
  ConversationDraftViewContext,
  useConversationDraftView,
} from '../navigation/conversationView';
import { composerReplyDraftAtom, type StagedList } from './roomInputDrafts';

/** Reports work that would be lost if this view stepped away. Draft text survives. */
export function useReportComposerWork(roomId: string, files: StagedList, transientWork: boolean) {
  const context = useContext(ConversationDraftViewContext);
  const signal = context?.composerWork;
  const durable = context?.view !== undefined;
  const view = useConversationDraftView();
  const store = useStore();
  useLayoutEffect(() => {
    if (!signal) return undefined;
    // Read the atoms at the point of stepping, even before React sees preparation start.
    const reply = durable ? undefined : composerReplyDraftAtom(roomId, view);
    const work = atom(
      (get) =>
        transientWork ||
        get(files.pendingStaging) > 0 ||
        (reply
          ? !!get(reply) || get(files).length > 0
          : get(files).some((item) => item.compression?.status === 'compressing'))
    );
    store.set(signal, work);
    return () => store.set(signal);
  }, [durable, files, roomId, signal, store, transientWork, view]);
}
