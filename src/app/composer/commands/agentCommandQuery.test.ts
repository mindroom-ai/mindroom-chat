import { createEditor, Editor } from 'slate';
import { describe, expect, it } from 'vitest';
import { getAgentCommandQuery, MINDROOM_COMMAND_PREFIX } from './agentCommandQuery';

const createTextEditor = (text: string, anchorOffset = text.length, focusOffset = anchorOffset) => {
  const editor = createEditor();
  editor.children = [
    {
      type: 'paragraph',
      children: [{ text }],
    },
  ] as any;
  editor.selection = {
    anchor: { path: [0, 0], offset: anchorOffset },
    focus: { path: [0, 0], offset: focusOffset },
  };
  return editor;
};

describe('getAgentCommandQuery', () => {
  it('returns query when command starts at beginning of message', () => {
    const editor = createTextEditor('!sch');
    const query = getAgentCommandQuery(editor, {
      anchor: { path: [0, 0], offset: 0 },
      focus: { path: [0, 0], offset: 4 },
    });

    expect(query?.prefix).toBe(MINDROOM_COMMAND_PREFIX);
    expect(query?.text).toBe('sch');
  });

  it('offers !model when typed but not when it is inline code', () => {
    const editor = createTextEditor('!model');
    const range = Editor.range(editor, [0]);
    expect(getAgentCommandQuery(editor, range)?.text).toBe('model');

    editor.children = [{ type: 'paragraph', children: [{ text: '!model', code: true }] }];
    expect(getAgentCommandQuery(editor, range)).toBeUndefined();
  });

  it('does not open the agent command menu inside a quote', () => {
    const editor = createEditor();
    editor.children = [
      { type: 'block-quote', children: [{ type: 'quote-line', children: [{ text: '!model' }] }] },
    ];
    const range = Editor.range(editor, [0, 0]);
    editor.selection = { anchor: range.focus, focus: range.focus };
    expect(getAgentCommandQuery(editor, range)).toBeUndefined();
  });

  it('returns undefined when command is not at beginning of message', () => {
    const editor = createTextEditor('hello !sch');
    const query = getAgentCommandQuery(editor, {
      anchor: { path: [0, 0], offset: 6 },
      focus: { path: [0, 0], offset: 10 },
    });

    expect(query).toBeUndefined();
  });

  it('returns undefined when selection is not collapsed', () => {
    const editor = createTextEditor('!schedule', 2, 9);
    const query = getAgentCommandQuery(editor, {
      anchor: { path: [0, 0], offset: 0 },
      focus: { path: [0, 0], offset: 9 },
    });

    expect(query).toBeUndefined();
  });
});
