import { useContext, useLayoutEffect } from 'react';
import { atom, useStore } from 'jotai';
import { ConversationDraftViewContext } from '../navigation/conversationView';
import { useReportUnsavedAnswer } from '../navigation/unsavedMessageAnswers';
import type { composerReplyDraftAtom, StagedList } from './roomInputDrafts';

/** Reports composer work that should hold this conversation in place. */
export function useReportComposerWork(
  reply: ReturnType<typeof composerReplyDraftAtom>,
  files: StagedList,
  transientWork: boolean,
  isForkDraft = false
) {
  const report = useReportUnsavedAnswer(false);
  const context = useContext(ConversationDraftViewContext);
  const signal = context?.composerWork;
  // A retained fork's staged files still protect it from automatic agent navigation.
  const protectStagedFiles = isForkDraft || context?.view === undefined;
  const store = useStore();
  useLayoutEffect(() => {
    // Follow draft atoms even when preparation changes before React renders again.
    const work = atom(
      (get) =>
        transientWork ||
        get(files.pendingStaging) > 0 ||
        (protectStagedFiles
          ? !!get(reply) || get(files).length > 0
          : get(files).some((item) => item.compression?.status === 'compressing'))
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
  }, [files, protectStagedFiles, reply, report, signal, store, transientWork]);
}
