import { useContext, useLayoutEffect } from 'react';
import { atom, useStore } from 'jotai';
import { ConversationDraftViewContext } from '../navigation/conversationView';
import { type UnsavedWorkKind, useReportUnsavedAnswer } from '../navigation/unsavedMessageAnswers';
import type { composerReplyDraftAtom, StagedList } from './roomInputDrafts';

/** Reports composer work that should hold this conversation in place. */
export function useReportComposerWork(
  reply: ReturnType<typeof composerReplyDraftAtom>,
  files: StagedList,
  transientWork: boolean,
  { isForkDraft = false, deferredDraft = false } = {}
) {
  const report = useReportUnsavedAnswer(false);
  const context = useContext(ConversationDraftViewContext);
  const signal = context?.composerWork;
  const retained = context?.view !== undefined;
  const store = useStore();
  useLayoutEffect(() => {
    // Follow draft atoms even when preparation changes before React renders again.
    const work = atom((get): UnsavedWorkKind | undefined => {
      const staging = get(files.pendingStaging) > 0;
      const staged = get(files);
      const hasDraft = !!get(reply) || staged.length > 0;
      // Home and Threads keep their staged board, but not preparation that hasn't reached it yet.
      const unretainedDraft = !retained && (staging || (!deferredDraft && hasDraft));
      if (transientWork || unretainedDraft) return 'transient';
      // Explicit visits can leave retained drafts; automatic actions still wait for a fork's files.
      if (
        staging ||
        (isForkDraft && hasDraft) ||
        staged.some((item) => item.compression?.status === 'compressing')
      )
        return 'automatic';
      return undefined;
    });
    if (signal) store.set(signal, atom((get) => get(work) !== undefined));
    const reportWork = () => {
      const kind = store.get(work);
      report(kind !== undefined, kind);
    };
    const unsubscribe = store.sub(work, reportWork);
    reportWork();
    return () => {
      unsubscribe();
      report(false);
      if (signal) store.set(signal);
    };
  }, [deferredDraft, files, isForkDraft, reply, report, retained, signal, store, transientWork]);
}
