import { createEditor, Editor, Transforms, type Descendant } from 'slate';
import { withHistory } from 'slate-history';
import { expect, it } from 'vitest';
import { toPlainText } from '../../editor/output';
import { BlockType } from '../../editor/types';
import {
  createMentionElement,
  createParagraphElement,
  withInlineElements,
} from '../../editor/utils';
import {
  aiSelection,
  applyAiText,
  extractAiText,
  snapshotAiDraft,
  undoAiText,
} from './slateAiEdit';

type Paragraph = ReturnType<typeof createParagraphElement>;
const paragraph = (...children: Paragraph['children']): Paragraph => ({
  type: BlockType.Paragraph,
  children,
});
const draft = (...children: Descendant[]) => {
  const editor = withInlineElements(withHistory(createEditor()));
  editor.children = children;
  return editor;
};

it('extracts a backward multi-block selection, with bounded context and visible atom names', () => {
  const prefix = 'A'.repeat(450);
  const mention = createMentionElement('@ada:example.org', 'Ada', false);
  const editor = draft(
    paragraph({ text: `${prefix}first ` }, mention, { text: ' line' }),
    paragraph({ text: `last ${'Z'.repeat(450)}` })
  );
  const selection = {
    anchor: { path: [1, 0], offset: 4 },
    focus: { path: [0, 0], offset: prefix.length },
  };
  Transforms.select(editor, selection);
  expect(aiSelection(editor)).toEqual(selection);
  expect(extractAiText(editor, selection)).toEqual({
    target_text: 'first Ada line\nlast',
    context_before: 'A'.repeat(400),
    context_after: ` ${'Z'.repeat(399)}`,
  });
  expect(extractAiText(editor, null)).toEqual({
    target_text: `${prefix}first Ada line\nlast ${'Z'.repeat(450)}`,
  });
});

it('replaces only the target, including multiline retries, without removing untouched atoms', () => {
  const mention = createMentionElement('@ada:example.org', 'Ada', false);
  const editor = draft(paragraph({ text: 'Hi ' }, mention, { text: ', rough text today.' }));
  const original = snapshotAiDraft(editor);
  const range = { anchor: { path: [0, 2], offset: 2 }, focus: { path: [0, 2], offset: 12 } };
  const first = applyAiText(editor, range, 'clear\ntext', false);
  expect(toPlainText(editor.children)).toBe('Hi Ada, clear\ntext today.');
  expect(Editor.node(editor, [0, 1])[0]).toBe(mention);
  expect(extractAiText(editor, first.range).target_text).toBe('clear\ntext');
  applyAiText(editor, first.range, 'different', true);
  expect(toPlainText(editor.children)).toBe('Hi Ada, different today.');
  expect(editor.history.undos).toHaveLength(1);
  editor.undo();
  expect(editor.children).toEqual(original.children);
});

it('restores the exact pre-edit tree and backward selection when whole draft becomes plain text', () => {
  const atom = createMentionElement('@ada:example.org', 'Ada', true);
  const editor = draft(
    paragraph({ text: 'To ', bold: true }, atom, { text: ': hi', italic: true }),
    paragraph({ text: 'Next line' })
  );
  Transforms.select(editor, { anchor: Editor.end(editor, []), focus: Editor.start(editor, []) });
  const before = snapshotAiDraft(editor);
  const applied = applyAiText(editor, null, 'New\n\nparagraph', false);
  expect(toPlainText(editor.children)).toBe('New\n\nparagraph');
  undoAiText(editor, before, applied.batch);
  expect(snapshotAiDraft(editor)).toEqual(before);
  expect(editor.history.undos).toHaveLength(0);
});
