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
  isForkDraft = false
) {
  const report = useReportUnsavedAnswer(false);
  const context = useContext(ConversationDraftViewContext);
  const signal = context?.composerWork;
  const appOwned = context?.view !== undefined;
  const paneLocal = context !== undefined && !appOwned;
  const store = useStore();
  useLayoutEffect(() => {
    // Follow draft atoms even when preparation changes before React renders again.
    const work = atom((get): UnsavedWorkKind | undefined => {
      const staging = get(files.pendingStaging) > 0;
      const staged = get(files);
      const hasDraft = !!get(reply) || staged.length > 0;
      // Only app-owned handles keep in-flight preparation; room boards keep ready files and Reply.
      if (transientWork || (!appOwned && staging) || (paneLocal && hasDraft)) return 'transient';
      // Explicit visits can leave durable drafts without relaxing the automatic holds.
      if (
        staging ||
        ((!appOwned || isForkDraft) && hasDraft) ||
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
  }, [appOwned, files, isForkDraft, paneLocal, reply, report, signal, store, transientWork]);
}
