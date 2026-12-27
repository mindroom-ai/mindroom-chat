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
  const report = useReportUnsavedAnswer(false);
  const context = useContext(ConversationDraftViewContext);
  const signal = context?.composerWork;
  const durable = context?.view !== undefined;
  const store = useStore();
  useLayoutEffect(() => {
    // Follow draft atoms even when preparation changes before React renders again.
    const work = atom(
      (get) =>
        transientWork ||
        get(files.pendingStaging) > 0 ||
        (durable
          ? get(files).some((item) => item.compression?.status === 'compressing')
          : !!get(reply) || get(files).length > 0)
    );
    if (signal) store.set(signal, work);
    const reportWork = () => report(store.get(work));
    const unsubscribe = store.sub(work, reportWork);
    reportWork();
    return () => {
      unsubscribe();
      report(false);
      if (signal) store.set(signal);
    };
  }, [durable, files, reply, report, signal, store, transientWork]);
}
