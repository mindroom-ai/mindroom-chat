import { useStore } from 'jotai';
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { createEditor, Editor, Transforms } from 'slate';
import {
  createParagraphElement,
  isEmptyEditor,
  resetEditor,
  resetEditorHistory,
  withInlineElements,
} from '../editor/utils';
import { roomIdToMsgDraftAtomFamily } from './roomInputDrafts';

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
  const initialValue = useMemo(() => {
    const draft = store.get(draftAtom);
    if (!draft.length) return [createParagraphElement()];
    // Normalize a private copy before Slate renders it, not the live editor during mount.
    const seed = withInlineElements(createEditor());
    seed.children = structuredClone(draft);
    Editor.normalize(seed, { force: true });
    return seed.children.length > 0 ? seed.children : [createParagraphElement()];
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
      if (draft.length > 0) Transforms.insertFragment(editor, JSON.parse(JSON.stringify(draft)));
      resetEditorHistory(editor);
    };
    // Slate has already rendered these nodes on mount. Replacing them here can leave focus
    // resolving a leaf with no DOM node: uncontrolled Slate subscribes to changes passively.
    if (editor.children === initialValue) {
      Transforms.deselect(editor);
      Transforms.select(editor, Editor.end(editor, []));
      resetEditorHistory(editor);
    } else restoreDraft(); // An already mounted editor switching keys.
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
  }, [draftAtom, draftKey, editor, initialValue, saveDraft, store]);

  return { initialValue, saveDraft };
};
