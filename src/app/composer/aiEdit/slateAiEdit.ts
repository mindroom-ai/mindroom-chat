import { Editor, Element, Range, Text, Transforms, type Descendant } from 'slate';
import { HistoryEditor } from 'slate-history';
import { toPlainText } from '../../editor/output';
import { createParagraphElement } from '../../editor/utils';

const fragmentText = (editor: Editor, range: Range): string => {
  const isBlock = (node: Descendant) => Element.isElement(node) && Editor.isBlock(editor, node);
  const read = (node: Descendant): string => {
    if (Text.isText(node)) return node.text;
    if (Editor.isVoid(editor, node)) return toPlainText(node);
    return node.children.map(read).join(node.children.some(isBlock) ? '\n' : '');
  };
  return Range.isCollapsed(range) ? '' : Editor.fragment(editor, range).map(read).join('\n');
};

export const aiSelection = (editor: Editor): Range | null =>
  editor.selection && fragmentText(editor, editor.selection).trim() ? editor.selection : null;

export const extractAiText = (editor: Editor, range: Range | null) => {
  if (!range) return { target_text: toPlainText(editor.children) };
  const [start, end] = Range.edges(range);
  return {
    target_text: fragmentText(editor, range),
    context_before: fragmentText(editor, { anchor: Editor.start(editor, []), focus: start }).slice(
      -400
    ),
    context_after: fragmentText(editor, { anchor: end, focus: Editor.end(editor, []) }).slice(
      0,
      400
    ),
  };
};

export const snapshotAiDraft = (editor: Editor) =>
  structuredClone({
    children: editor.children,
    selection: editor.selection,
  });

type Snapshot = ReturnType<typeof snapshotAiDraft>;

const replaceDocument = (editor: Editor, nodes: Descendant[]) => {
  Editor.withoutNormalizing(editor, () => {
    for (let index = editor.children.length - 1; index >= 0; index -= 1) {
      Transforms.removeNodes(editor, { at: [index] });
    }
    Transforms.insertNodes(editor, nodes, { at: [0] });
  });
};

export const applyAiText = (editor: Editor, range: Range | null, text: string, retry: boolean) => {
  const selectionBefore = editor.selection;
  const previous = editor.history.undos.at(-1);
  let appliedRange: Range | null = null;
  const lines = text.split(/\r\n?|\n/);
  const apply = () => {
    if (!range) {
      replaceDocument(
        editor,
        lines.map((line) => ({ ...createParagraphElement(), children: [{ text: line }] }))
      );
      Transforms.select(editor, Editor.end(editor, []));
      return;
    }
    Transforms.select(editor, range);
    if (Range.isExpanded(range)) Transforms.delete(editor);
    const start = Editor.pointRef(editor, editor.selection!.anchor, { affinity: 'backward' });
    try {
      lines.forEach((line, index) => {
        if (index > 0) editor.insertBreak();
        if (line) editor.insertText(line);
      });
      appliedRange = { anchor: start.current!, focus: editor.selection!.focus };
    } finally {
      start.unref();
    }
  };
  if (retry) HistoryEditor.withMerging(editor, apply);
  else HistoryEditor.withNewBatch(editor, apply);
  const batch = editor.history.undos.at(-1);
  if (batch && batch !== previous) batch.selectionBefore = selectionBefore;
  return { range: appliedRange as Range | null, batch };
};

export const undoAiText = (
  editor: Editor,
  snapshot: Snapshot,
  batch: Editor['history']['undos'][number] | undefined
) => {
  if (batch && editor.history.undos.at(-1) === batch) editor.undo();
  else HistoryEditor.withNewBatch(editor, () => replaceDocument(editor, snapshot.children));
  if (snapshot.selection) Transforms.select(editor, snapshot.selection);
  else Transforms.deselect(editor);
};
