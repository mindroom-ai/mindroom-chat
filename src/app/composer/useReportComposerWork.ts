import { useContext, useLayoutEffect } from 'react';
import { atom, useStore } from 'jotai';
import { ConversationDraftViewContext } from '../navigation/conversationView';
import { useReportUnsavedAnswer } from '../navigation/unsavedMessageAnswers';
import type { composerReplyDraftAtom, StagedList } from './roomInputDrafts';

/** Reports work that would be lost if this view stepped away. Draft text survives. */
export function useReportComposerWork(
  reply: ReturnType<typeof composerReplyDraftAtom>,
  files: StagedList,
  transientWork: boolean
) {
  useReportUnsavedAnswer(transientWork);
  const context = useContext(ConversationDraftViewContext);
  const signal = context?.composerWork;
  const durable = context?.view !== undefined;
  const store = useStore();
  useLayoutEffect(() => {
    if (!signal) return undefined;
    // Read the atoms at the point of stepping, even before React sees preparation start.
    const work = atom(
      (get) =>
        transientWork ||
        get(files.pendingStaging) > 0 ||
        (durable
          ? get(files).some((item) => item.compression?.status === 'compressing')
          : !!get(reply) || get(files).length > 0)
    );
    store.set(signal, work);
    return () => store.set(signal);
  }, [durable, files, reply, signal, store, transientWork]);
}
