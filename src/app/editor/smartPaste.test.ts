import { createEditor, Editor, Transforms, type Descendant } from 'slate';
import { withHistory } from 'slate-history';
import { describe, expect, it, vi } from 'vitest';
import { withWordUndo } from './history';
import { toggleBlockFormat } from './blockFormat';
import { htmlToEditorInput } from './input';
import { toMatrixCustomHTML, toPlainText } from './output';
import { createMarkdownDecorate } from './markdownDecorations';
import { insertLinkPaste, insertSmartPaste } from './smartPaste';
import { BlockType } from './types';
import {
  createLinkElement,
  createMentionElement,
  createParagraphElement,
  withInlineElements,
} from './utils';

const paragraph = createParagraphElement;
const list = (...items: string[]): Descendant => ({
  type: BlockType.UnorderedList,
  children: items.map((text) => ({ type: BlockType.ListItem, children: [{ text }] })),
});
const editorWith = (children: Descendant[] = [paragraph()]) => {
  const editor = withWordUndo(withHistory(createEditor()));
  editor.children = children;
  Transforms.select(editor, Editor.end(editor, []));
  return editor;
};

const clipboard = (metadata = '') => ({ getData: vi.fn(() => metadata) });

describe('pasting web links on selected text', () => {
  const url = 'https://example.org/docs';
  const linkPaste = (editor: Editor, text = url, markdown = true) =>
    insertLinkPaste(editor, text, { markdown, exceedsBudget: () => false });

  it.each(['README.md', 'deploy.sh'])('links the filename %s as a label', (filename) => {
    const editor = editorWith([paragraph(filename)]);
    Transforms.select(editor, Editor.range(editor, []));
    expect(linkPaste(editor)).toBe('inserted');
    expect(toMatrixCustomHTML(editor.children, { markdown: true })).toBe(
      `<p><a href="${url}">${filename}</a></p>`
    );
  });

  it('pastes a portable destination on selected text without admitting app auth URLs', () => {
    const editor = editorWith([paragraph('Open Usage')]);
    Transforms.select(editor, Editor.range(editor, []));
    expect(linkPaste(editor, 'mindroom://auth/callback')).not.toBe('inserted');
    expect(linkPaste(editor, 'mindroom://ui/page/usage')).toBe('inserted');
    expect(toMatrixCustomHTML(editor.children, { markdown: true })).toBe(
      '<p><a href="mindroom://ui/page/usage">Open Usage</a></p>'
    );
  });

  it.each([false, true])(
    'preserves mixed marks and types outside the link (Markdown: %s)',
    (markdown) => {
      const children: Descendant[] = [
        {
          type: 'paragraph',
          children: [
            { text: 'See ', italic: true },
            { text: '[draft]', bold: true },
            { text: ' notes' },
          ],
        },
      ];
      const editor = withInlineElements(editorWith(children));
      Transforms.select(editor, {
        anchor: { path: [0, 1], offset: 0 },
        focus: Editor.end(editor, []),
      });
      const href = 'https://example.org/page)?tab[]=all&copy;';
      expect(linkPaste(editor, href, markdown)).toBe('inserted');
      if (markdown) {
        expect(createMarkdownDecorate()([editor, []]).some(({ linkLabel }) => linkLabel)).toBe(
          true
        );
      }
      editor.insertText('!');
      const queryKey = markdown ? 'tab%5B%5D' : 'tab[]';
      const linked = `<i>See </i><a href="https://example.org/page)?${queryKey}=all&amp;copy;"><strong>[draft]</strong> notes</a>`;
      expect(toMatrixCustomHTML(editor.children, { markdown })).toContain(`${linked}!`);
      editor.undo();
      editor.undo();
      expect(editor.children).toEqual(children);
      editor.redo();
      editor.insertText('.');
      expect(toMatrixCustomHTML(editor.children, { markdown })).toContain(`${linked}.`);
    }
  );

  it.each([
    [
      'guide',
      '<p>Read <strong>the <a href="https://example.org/docs">guide</a></strong> today.</p>',
    ],
    [
      '**the guide**',
      '<p>Read <a href="https://example.org/docs"><strong>the guide</strong></a> today.</p>',
    ],
  ])('wraps %j when the surrounding emphasis remains intact', (label, expected) => {
    const draft = 'Read **the guide** today.';
    const editor = editorWith([paragraph(draft)]);
    const offset = draft.indexOf(label);
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset },
      focus: { path: [0, 0], offset: offset + label.length },
    });
    expect(linkPaste(editor)).toBe('inserted');
    expect(toMatrixCustomHTML(editor.children, { markdown: true })).toBe(expected);
  });

  it('links part of a marked leaf if its Markdown survives the split', () => {
    const draft = '||secret|| Read the guide, please.';
    const editor = editorWith([{ type: 'paragraph', children: [{ text: draft, italic: true }] }]);
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: draft.indexOf('the guide') },
      focus: { path: [0, 0], offset: draft.indexOf(',') },
    });
    expect(linkPaste(editor)).toBe('inserted');
    expect(toMatrixCustomHTML(editor.children, { markdown: true })).toBe(
      `<p><i><span data-mx-spoiler>secret</span> Read </i><a href="${url}"><i>the guide</i></a><i>, please.</i></p>`
    );
  });

  it('leaves selected whitespace with its original Slate marks', () => {
    const children: Descendant[] = [
      {
        type: 'paragraph',
        children: [{ text: ' ', italic: true }, { text: ' guide ', bold: true }, { text: ' ' }],
      },
    ];
    const editor = editorWith(children);
    Transforms.select(editor, Editor.range(editor, []));
    expect(linkPaste(editor)).toBe('inserted');
    expect(toMatrixCustomHTML(editor.children, { markdown: true })).toBe(
      `<p><i> </i><strong> </strong><a href="${url}"><strong>guide</strong></a><strong> </strong></p>`
    );
    expect(toPlainText(editor.children)).toBe(`  [guide](${url})  `);
    editor.undo();
    expect(editor.children).toEqual(children);
  });

  it.each([
    'https://',
    'https:example.org',
    'https://example.org extra',
    'https://example.org\nhttps://b.org',
    'javascript:alert(1)',
    'https://example.org@other.org',
  ])('does not intercept %j', (href) => {
    const editor = editorWith([paragraph('label')]);
    Transforms.select(editor, Editor.range(editor, []));
    expect(linkPaste(editor, href)).toBeUndefined();
  });

  it.each([
    { children: [paragraph('label')], offsets: [1, 1] },
    { children: [paragraph('  ')] },
    { children: [paragraph('first'), paragraph('second')] },
    { children: [paragraph('/plain label')], offsets: [7, 12] },
    { children: [paragraph('/join room')], offsets: [6, 10] },
    { children: [paragraph('!model default')], offsets: [7, 14] },
    { children: [paragraph('/notice label')], offsets: [1, 13] },
    { children: [paragraph('/me ```'), paragraph('code')], path: [1] },
    { children: [paragraph('`code`')] },
    { children: [paragraph('```'), paragraph('code')], path: [1] },
    {
      children: [{ type: 'paragraph', children: [{ text: 'code', code: true }] }],
      markdown: false,
    },
    { children: [paragraph('[label](https://old.org)')], offsets: [1, 6] },
    { children: [paragraph('[label](https://old.org)')], offsets: [8, 23] },
    { children: [paragraph('See https://old.org/docs')], offsets: [20, 24] },
    { children: [paragraph('See example.org')], offsets: [4, 11] },
    { children: [paragraph('http://example.sh')] },
    { children: [paragraph('support@example.org')] },
    { children: [paragraph('Email support@example.org')], offsets: [6, 13], markdown: false },
    {
      children: [
        {
          type: 'paragraph',
          children: [
            { text: 'before ' },
            createLinkElement('https://old.org', 'label'),
            { text: '' },
          ],
        },
      ],
      path: [0, 1],
    },
    {
      children: [
        {
          type: 'paragraph',
          children: [
            { text: 'Hi ' },
            createMentionElement('@ada:example.org', 'Ada', false),
            { text: ' there' },
          ],
        },
      ],
    },
  ] satisfies {
    children: Descendant[];
    path?: number[];
    offsets?: [number, number];
    markdown?: boolean;
  }[])('lets ordinary paste handle $children', ({ children, path, offsets, markdown }) => {
    const editor = withInlineElements(editorWith(children));
    Transforms.select(
      editor,
      offsets
        ? {
            anchor: { path: [0, 0], offset: offsets[0] },
            focus: { path: [0, 0], offset: offsets[1] },
          }
        : Editor.range(editor, path ?? [])
    );
    expect(linkPaste(editor, url, markdown)).toBeUndefined();
    expect(editor.children).toEqual(children);
  });
});

describe('smart paste', () => {
  it('leaves indented code in a footnote alone even when another code block follows it', () => {
    const lines = ['note[^n]', '', '[^n]: text', '', '        code', '', '```', 'outer', '```'];
    const editor = editorWith(lines.map(paragraph));
    Transforms.select(editor, Editor.end(editor, [4]));
    expect(insertSmartPaste(editor, 'git status', 'code', clipboard(), true)).toBeUndefined();
  });

  it('uses a CommonMark-safe inline delimiter, without trimming spaces', () => {
    const editor = editorWith();
    expect(insertSmartPaste(editor, ' `cmd` ', 'code', clipboard(), true)).toBe('inserted');
    expect(toMatrixCustomHTML(editor.children, { markdown: true })).toBe(
      '<p><code> `cmd` </code></p>'
    );
  });

  it('does not let an existing backslash escape the inline code wrapper', () => {
    const children = [paragraph('C:\\folder')];
    const editor = editorWith(children);
    Transforms.select(editor, {
      anchor: Editor.end(editor, []),
      focus: { path: [0, 0], offset: 3 },
    });
    expect(insertSmartPaste(editor, 'Windows', 'code', clipboard(), true)).toBeUndefined();
    expect(editor.children).toEqual(children);
  });

  it('still inserts inline code after an escaped backslash', () => {
    const editor = editorWith([paragraph('C:\\\\')]);
    expect(insertSmartPaste(editor, 'Windows', 'code', clipboard(), true)).toBe('inserted');
    expect(toMatrixCustomHTML(editor.children, { markdown: true })).toBe(
      '<p>C:\\<code>Windows</code></p>'
    );
  });

  it('still smart-pastes after prose followed by four spaces', () => {
    const editor = editorWith([paragraph('Run    ')]);
    expect(insertSmartPaste(editor, 'git status', 'code', clipboard(), true)).toBe('inserted');
    expect(toPlainText(editor.children)).toBe('Run    `git status`');
  });

  it('smart-pastes on an indented Markdown list continuation', () => {
    const editor = editorWith([paragraph('1. Steps'), paragraph('    ')]);
    expect(insertSmartPaste(editor, 'git status', 'code', clipboard(), true)).toBe('inserted');
    const html = toMatrixCustomHTML(editor.children, { markdown: true });
    expect(html).toContain('<ol>');
    expect(html).toContain('<code>git status</code>');
  });

  it.each([
    ['[Docs](', ')', '<a href="https://example.org/docs">Docs</a>'],
    ['See ', '', '<code>https://example.org/docs</code>'],
  ])('preserves the paste context after %j', (prefix, suffix, html) => {
    const editor = editorWith([paragraph(prefix)]);
    const url = 'https://example.org/docs';
    if (!insertSmartPaste(editor, url, 'code', clipboard(), true)) editor.insertText(url);
    if (suffix) editor.insertText(suffix);
    expect(toMatrixCustomHTML(editor.children, { markdown: true })).toContain(html);
  });

  it('uses ordinary paste to replace part of a Markdown link destination', () => {
    const draft = '[Docs](https://example.org/old)';
    const editor = editorWith([paragraph(draft)]);
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: draft.indexOf('old') },
      focus: { path: [0, 0], offset: draft.indexOf(')') },
    });
    expect(insertSmartPaste(editor, 'new', 'code', clipboard(), true)).toBeUndefined();
    editor.insertText('new');
    expect(toMatrixCustomHTML(editor.children, { markdown: true })).toContain(
      '<a href="https://example.org/new">Docs</a>'
    );
  });

  it.each([false, true])('types after a Markdown inline paste (redo: %s)', (redo) => {
    const initial = [paragraph('Run this: ')];
    const editor = editorWith(initial);
    expect(insertSmartPaste(editor, 'git status', 'code', clipboard(), true)).toBe('inserted');
    if (redo) {
      editor.undo();
      expect(editor.children).toEqual(initial);
      editor.redo();
    }
    editor.insertText(' next');
    expect(toPlainText(editor.children)).toBe('Run this: `git status` next');
  });

  it('inserts rich inline code with one-step replacement and does not carry the mark forward', () => {
    const editor = editorWith([paragraph('run this now')]);
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: 4 },
      focus: { path: [0, 0], offset: 8 },
    });
    expect(insertSmartPaste(editor, 'git status', 'code', clipboard(), false)).toBe('inserted');
    expect(toMatrixCustomHTML(editor.children)).toBe('run <code>git status</code> now<br/>');
    editor.insertText('!');
    expect(toMatrixCustomHTML(editor.children)).toBe('run <code>git status</code>! now<br/>');
    editor.undo();
    expect(toPlainText(editor.children)).toBe('run git status now');
    editor.undo();
    expect(editor.children).toEqual([paragraph('run this now')]);
  });

  it.each([
    ['an inline comment', htmlToEditorInput('<code>// comment</code>', false)[0]!],
    ['a code block', htmlToEditorInput('<pre><code>/usr/bin/example</code></pre>', false)[0]!],
    ['a code-marked bang', htmlToEditorInput('<code>!example</code>', false)[0]!],
  ] as const)('still smart-pastes after leading rich code (%s)', (_label, leading) => {
    const editor = editorWith([leading, paragraph('then ')]);
    expect(insertSmartPaste(editor, 'echo hi', 'code', clipboard(), false)).toBe('inserted');
    expect(toMatrixCustomHTML(editor.children)).toContain('then <code>echo hi</code>');
  });

  it('keeps ordinary paste for a typed command in a rich list', () => {
    const editor = editorWith([list('/kick ')]);
    expect(insertSmartPaste(editor, 'text', 'code', clipboard(), false)).toBeUndefined();
  });

  it.each([true, false])(
    'keeps the caret after redoing multiline paste into an empty composer (markdown: %s)',
    (markdown) => {
      const editor = editorWith();
      expect(insertSmartPaste(editor, 'first\nsecond', 'code', clipboard(), markdown)).toBe(
        'inserted'
      );
      const pasted = structuredClone(editor.children);

      editor.undo();
      expect(editor.children).toEqual([paragraph()]);
      editor.redo();
      expect(editor.children).toEqual(pasted);
      expect(editor.selection).toEqual({
        anchor: Editor.end(editor, []),
        focus: Editor.end(editor, []),
      });
      editor.insertText('continued');
      expect(editor.children).toEqual([...pasted.slice(0, -1), paragraph('continued')]);
    }
  );

  it.each([true, false])(
    'preserves code, language, and suffix when splitting a list (markdown: %s)',
    (markdown) => {
      const children = [list('first', 'before REPLACE after', 'last')];
      const editor = editorWith(children);
      Transforms.select(editor, {
        anchor: { path: [0, 1, 0], offset: 7 },
        focus: { path: [0, 1, 0], offset: 14 },
      });
      const data = clipboard('{"mode":"typescriptreact"}');
      expect(insertSmartPaste(editor, '  <A/>\r\n```\r\r', 'vscode', data, markdown)).toBe(
        'inserted'
      );
      expect(data.getData).toHaveBeenCalledExactlyOnceWith('vscode-editor-data');
      const html = toMatrixCustomHTML(editor.children, { markdown });
      expect(html).toContain(
        '<pre><code class="language-tsx">  &lt;A/&gt;\n```\n\n\n</code></pre>'
      );
      expect(toPlainText(editor.children)).toBe(
        '- first\n- before \n````tsx\n  <A/>\n```\n\n\n````\n\n-  after\n- last'
      );
      expect(editor.selection?.anchor).toEqual({ path: [markdown ? 7 : 2, 0], offset: 0 });
      editor.undo();
      expect(editor.children).toEqual(children);
    }
  );

  describe.each([true, false])('multiline replacement across blocks (markdown: %s)', (markdown) => {
    const code: Descendant[] = markdown
      ? ['```', 'a', 'b', '```'].map(paragraph)
      : [
          {
            type: BlockType.CodeBlock,
            children: ['a', 'b'].map((text) => ({
              type: BlockType.CodeLine,
              children: [{ text }],
            })),
          },
        ];

    it.each([
      {
        name: 'paragraph to list',
        children: [paragraph('foo first'), paragraph('selected'), list('line bar', 'last')],
        selection: {
          anchor: { path: [0, 0], offset: 4 },
          focus: { path: [2, 0, 0], offset: 4 },
        },
        expected: [paragraph('foo '), ...code, paragraph(), list(' bar', 'last')],
      },
      {
        name: 'list to paragraph',
        children: [list('first', 'foo next'), paragraph('line bar')],
        selection: {
          anchor: { path: [1, 0], offset: 4 },
          focus: { path: [0, 1, 0], offset: 4 },
        },
        expected: [list('first', 'foo '), ...code, paragraph(' bar')],
      },
    ])(
      'preserves the unselected block fragments from $name',
      ({ children, selection, expected }) => {
        const editor = editorWith(children);
        Transforms.select(editor, selection);
        expect(insertSmartPaste(editor, 'a\nb', 'code', clipboard(), markdown)).toBe('inserted');
        expect(editor.children).toEqual(expected);
        expect(editor.selection?.anchor).toEqual({ path: [code.length + 1, 0], offset: 0 });

        editor.undo();
        expect(editor.children).toEqual(children);
        expect(editor.selection).toEqual(selection);
      }
    );
  });

  it('keeps actual trailing empty lines through HTML import and drops language when toggled out', () => {
    const editor = editorWith();
    insertSmartPaste(editor, '  body\n\n', 'vscode', clipboard('{"mode":"shellscript"}'), false);
    const [block] = editor.children;
    const html = toMatrixCustomHTML(editor.children);
    expect(htmlToEditorInput(html, false)[0]).toEqual(block);
    Transforms.select(editor, Editor.start(editor, []));
    toggleBlockFormat(editor, BlockType.CodeBlock);
    expect(editor.children[0]).toEqual(paragraph('  body'));
    expect(editor.children[1]).toMatchObject({ type: BlockType.CodeBlock, language: 'bash' });
  });

  it.each([
    ['typescriptreact', 'tsx'],
    ['javascriptreact', 'jsx'],
    ['shellscript', 'bash'],
    ['jsonc', 'json'],
    ['plaintext', ''],
    ['log', ''],
    ['scminput', ''],
    ['output', ''],
    ['mermaid', ''],
    ['unknown', ''],
    ['constructor', ''],
    ['python html', ''],
    ['PYTHON', ''],
    ['`js`', ''],
  ])('maps only validated VS Code modes (%s)', (mode, language) => {
    const editor = editorWith();
    insertSmartPaste(editor, 'a\nb', 'vscode', clipboard(JSON.stringify({ mode })), false);
    expect(toPlainText(editor.children).split('\n')[0]).toBe(`\`\`\`${language}`);
  });

  it('ignores malformed metadata and does not look at terminal or single-line metadata', () => {
    const editor = editorWith();
    const data = clipboard('{');
    insertSmartPaste(editor, 'single', 'vscode', data, false);
    insertSmartPaste(editor, 'multi\nline', 'code', data, false);
    expect(data.getData).not.toHaveBeenCalled();
    insertSmartPaste(editor, 'multi\nline', 'vscode', data, false);
    insertSmartPaste(
      editor,
      'multi\nline',
      'vscode',
      clipboard(JSON.stringify({ mode: 'python', padding: ' '.repeat(4096) })),
      false
    );
    expect(toMatrixCustomHTML(editor.children)).not.toContain('language-');
  });

  it.each([
    [['/plain a'], 0, 8],
    [['intro', '```js', 'open fence'], 2, 4],
    [['~~~', 'inside', '~~~~', 'after'], 1, 4],
    [['```', 'code', '```'], 2, 3],
    [['> ```', '> quote code', '> ```'], 1, 7],
    [['- ```', '  list code', '  ```'], 1, 6],
    [['a `span` b'], 0, 6],
    [['a ``unclosed'], 0, 9],
    [['a `multi', 'line` b'], 1, 2],
    [['a `span` b'], 0, 8],
  ] as const)('leaves Markdown syntax and /plain alone (%j)', (lines, line, offset) => {
    const editor = editorWith(lines.map(paragraph));
    Transforms.select(editor, { path: [line, 0], offset });
    expect(insertSmartPaste(editor, 'git status', 'code', clipboard(), true)).toBeUndefined();
    expect(editor.children).toEqual(lines.map(paragraph));
    expect(editor.history.undos).toHaveLength(0);
  });

  it.each(['```js', '~~~'])(
    'leaves the empty last paragraph in an unclosed %s fence alone',
    (fence) => {
      const children = [paragraph(fence), paragraph()];
      const editor = editorWith(children);
      expect(insertSmartPaste(editor, 'git status', 'code', clipboard(), true)).toBeUndefined();
      expect(editor.children).toEqual(children);
      expect(editor.history.undos).toHaveLength(0);
    }
  );

  it.each(['```', '~~~'])(
    'allows smart paste in an empty paragraph after a closed %s fence',
    (fence) => {
      const editor = editorWith([
        paragraph(fence),
        paragraph('code'),
        paragraph(fence),
        paragraph(),
      ]);
      expect(insertSmartPaste(editor, 'git status', 'code', clipboard(), true)).toBe('inserted');
      expect(editor.children.at(-1)).toEqual(paragraph('`git status`'));
    }
  );

  it.each([true, false])('leaves a pending code mark alone (markdown: %s)', (markdown) => {
    const children = [paragraph('prefix ')];
    const editor = editorWith(children);
    Editor.addMark(editor, 'code', true);
    expect(insertSmartPaste(editor, 'a\nb', 'code', clipboard(), markdown)).toBeUndefined();
    expect(editor.children).toEqual(children);
    expect(Editor.marks(editor)?.code).toBe(true);
    expect(editor.history.undos).toHaveLength(0);
  });

  it('does not replace a range crossing structural code or inline code marks', () => {
    for (const code of [
      {
        type: BlockType.CodeBlock,
        children: [{ type: BlockType.CodeLine, children: [{ text: 'code' }] }],
      },
      { type: BlockType.Paragraph, children: [{ text: 'code', code: true }] },
    ] satisfies Descendant[]) {
      const editor = editorWith([paragraph('a'), code, paragraph('b')]);
      Transforms.select(editor, {
        anchor: Editor.start(editor, []),
        focus: Editor.end(editor, []),
      });
      expect(insertSmartPaste(editor, 'a\nb', 'code', clipboard(), false)).toBeUndefined();
      expect(editor.children[1]).toEqual(code);
    }
  });
});
