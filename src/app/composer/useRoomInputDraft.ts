import { useStore } from 'jotai';
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { createEditor, Editor, Transforms } from 'slate';
import { HistoryEditor } from 'slate-history';
import {
  createParagraphElement,
  isEmptyEditor,
  resetEditor,
  resetEditorHistory,
  withInlineElements,
} from '../editor/utils';
import { getSafeLocalStorage } from '../lib/safeLocalStorage';
import { getMsgDraftStorageKey, roomIdToMsgDraftAtomFamily } from './roomInputDrafts';

// The drafts mounted composers show, each counted once per composer.
const shownDrafts = new Map<string, number>();

/** Whether a mounted composer shows the draft under `draftKey` (`getRoomInputDraftKey`). */
export const isDraftShown = (draftKey: string): boolean => shownDrafts.has(draftKey);

/**
 * Keeps the editor's text as the draft under `draftKey`: a room and thread's
 * (`getRoomInputDraftKey`), or Home's ask field's (`getHomeAskDraftKey`).
 */
export const useRoomInputDraft = (editor: Editor, draftKey: string) => {
  const store = useStore();
  const draftAtom = roomIdToMsgDraftAtomFamily(draftKey);
  const { initialDraft, initialValue } = useMemo(() => {
    const initialDraft = store.get(draftAtom);
    if (!initialDraft.length) return { initialDraft, initialValue: [createParagraphElement()] };
    // Normalize a private copy before Slate renders it, not the live editor during mount.
    const seed = withInlineElements(createEditor());
    seed.children = structuredClone(initialDraft);
    Editor.normalize(seed, { force: true });
    return {
      initialDraft,
      initialValue: seed.children.length > 0 ? seed.children : [createParagraphElement()],
    };
    // A replacement editor takes a fresh initialValue even when the draft key stays the same.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftAtom, editor, store]);
  const activeRef = useRef<{ editor: Editor; atom: typeof draftAtom }>(undefined);
  const savingRef = useRef(false);

  const saveDraft = useCallback(() => {
    if (activeRef.current?.editor !== editor || activeRef.current.atom !== draftAtom) return;
    const draft = isEmptyEditor(editor) ? [] : editor.children;
    if (JSON.stringify(draft) === JSON.stringify(store.get(draftAtom))) return;
    savingRef.current = true;
    try {
      store.set(draftAtom, draft);
    } finally {
      savingRef.current = false;
    }
  }, [draftAtom, editor, store]);

  useLayoutEffect(() => {
    const restoreDraft = () => {
      if (savingRef.current) return;
      const draft = store.get(draftAtom);
      resetEditor(editor);
      if (draft.length > 0) Transforms.insertFragment(editor, structuredClone(draft));
      resetEditorHistory(editor);
    };
    // Slate has already rendered these nodes on mount. Replacing them here can leave focus
    // resolving a leaf with no DOM node: uncontrolled Slate subscribes to changes passively.
    // Activity keeps those nodes when hidden, but the draft can change while unsubscribed.
    if (editor.children === initialValue && store.get(draftAtom) === initialDraft) {
      Transforms.deselect(editor);
      Transforms.select(editor, Editor.end(editor, []));
      resetEditorHistory(editor);
    } else restoreDraft();
    activeRef.current = { editor, atom: draftAtom };
    const unsubscribe = store.sub(draftAtom, restoreDraft);
    shownDrafts.set(draftKey, (shownDrafts.get(draftKey) ?? 0) + 1);
    return () => {
      saveDraft();
      activeRef.current = undefined;
      unsubscribe();
      const shown = (shownDrafts.get(draftKey) ?? 1) - 1;
      if (shown > 0) shownDrafts.set(draftKey, shown);
      else shownDrafts.delete(draftKey);
    };
  }, [draftAtom, draftKey, editor, initialDraft, initialValue, saveDraft, store]);

  const appendDraft = useCallback(
    (text: string) => {
      if (activeRef.current?.editor !== editor || activeRef.current.atom !== draftAtom)
        return false;
      // The mounted atom does not see another tab's writes. Check before saving anything.
      const saved = store.get(draftAtom);
      try {
        const stored = getSafeLocalStorage()?.getItem(getMsgDraftStorageKey(draftKey));
        if (stored !== (saved.length ? JSON.stringify(saved) : null)) return false;
      } catch {
        return false;
      }
      const paragraphs = text.split(/\r\n?|\n/).map(createParagraphElement);
      const insert = () =>
        Editor.withoutNormalizing(editor, () => {
          if (editor.children.length && isEmptyEditor(editor))
            Transforms.removeNodes(editor, { at: [0] });
          Transforms.insertNodes(editor, paragraphs, { at: [editor.children.length] });
          Transforms.select(editor, Editor.end(editor, []));
        });
      if (HistoryEditor.isHistoryEditor(editor)) HistoryEditor.withNewBatch(editor, insert);
      else insert();
      saveDraft();
      return true;
    },
    [draftAtom, draftKey, editor, saveDraft, store]
  );

  return { initialValue, saveDraft, appendDraft };
};
