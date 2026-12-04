import { Capacitor } from '@capacitor/core';
import { createEditor, type Descendant } from 'slate';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { htmlHasEditorAtoms, htmlToEditorInput } from '../../editor/input';
import { createMarkdownDecorate } from '../../editor/markdownDecorations';
import { createMentionElement, withInlineElements } from '../../editor/utils';
import { getMarkdownEngine, loadMarkdownEngine } from '../../rich-text/markdown/loadMarkdownEngine';
import { getEditedContent, getEditorDocument, isUnchanged } from './MessageEditor';

beforeAll(loadMarkdownEngine);

const ME = '@me:example.org';

const editorWith = (document: Descendant[]) => {
  const editor = withInlineElements(createEditor());
  editor.children = document;
  return editor;
};

/** Opens the editor on `content` and saves it as it is. */
const resave = (content: Record<string, unknown>, markdown = true) =>
  getEditedContent(
    editorWith(getEditorDocument(content, markdown)),
    markdown,
    String(content.msgtype),
    ME
  );

describe('the content of an edit', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the message type it is given', async () => {
    const editor = editorWith([{ type: 'paragraph', children: [{ text: 'waves again' }] }]);
    expect(await getEditedContent(editor, true, 'm.emote', ME)).toEqual({
      msgtype: 'm.emote',
      body: 'waves again',
      'm.mentions': {},
    });
  });

  it('drops HTML that only repeats the body, and keeps HTML that formats it', async () => {
    const plain = editorWith([{ type: 'paragraph', children: [{ text: 'just text' }] }]);
    expect(await getEditedContent(plain, true, 'm.text', ME)).not.toHaveProperty('formatted_body');

    const bold = editorWith([{ type: 'paragraph', children: [{ text: 'now **bold**' }] }]);
    expect(await getEditedContent(bold, true, 'm.text', ME)).toMatchObject({
      format: 'org.matrix.custom.html',
      formatted_body: '<p>now <strong>bold</strong></p>',
    });
  });

  it('saves Markdown after /plain, as its styling in the edit box shows it', async () => {
    const editor = editorWith([{ type: 'paragraph', children: [{ text: '/plain **bold**' }] }]);
    expect(await getEditedContent(editor, true, 'm.text', ME)).toMatchObject({
      formatted_body: '<p>/plain <strong>bold</strong></p>',
    });
    // The edit box styles without reading commands, as `MessageEditor` passes no `markdownCommands`.
    expect(createMarkdownDecorate()([editor, []])).toContainEqual(
      expect.objectContaining({ bold: true })
    );
  });

  it('leaves multiline spans undecorated but preserves them when sent', async () => {
    const editor = editorWith(
      getEditorDocument(
        {
          msgtype: 'm.text',
          body: 'first\nsecond',
          format: 'org.matrix.custom.html',
          formatted_body: '<strong>first\nsecond</strong>',
        },
        true
      )
    );
    expect(editor.children).toEqual([
      { type: 'paragraph', children: [{ text: '**first\nsecond**' }] },
    ]);
    expect(createMarkdownDecorate()([editor, []])).toEqual([]);
    // CommonMark permits emphasis across a soft break.
    expect(await getEditedContent(editor, true, 'm.text', ME)).toEqual({
      msgtype: 'm.text',
      body: '**first\nsecond**',
      format: 'org.matrix.custom.html',
      formatted_body: '<p><strong>first<br />\nsecond</strong></p>',
      'm.mentions': {},
    });
  });

  it('lists the people the new text mentions, never the sender', async () => {
    const editor = editorWith([
      {
        type: 'paragraph',
        children: [
          { text: 'cc ' },
          createMentionElement('@ada:example.org', 'Ada', false),
          { text: ' ' },
          createMentionElement(ME, 'Me', true),
          { text: '' },
        ],
      },
    ]);
    expect((await getEditedContent(editor, true, 'm.text', ME))?.['m.mentions']).toEqual({
      user_ids: ['@ada:example.org'],
    });
  });

  it('is nothing when the text was cleared', async () => {
    const editor = editorWith([{ type: 'paragraph', children: [{ text: '  ' }] }]);
    expect(await getEditedContent(editor, true, 'm.text', ME)).toBeUndefined();
  });

  it.each([
    ['a plain message', { msgtype: 'm.text', body: 'Hello there' }],
    ['a message over several lines', { msgtype: 'm.text', body: 'one\ntwo\nthree' }],
    [
      'a message with Markdown formatting',
      {
        msgtype: 'm.text',
        body: 'a **bold** move',
        format: 'org.matrix.custom.html',
        formatted_body: '<p>a <strong>bold</strong> move</p>',
      },
    ],
    [
      'a message that mentions someone',
      {
        msgtype: 'm.text',
        body: 'cc Ada',
        format: 'org.matrix.custom.html',
        formatted_body: '<p>cc <a href="https://matrix.to/#/@ada:example.org">Ada</a></p>',
      },
    ],
    [
      'a message with a code block',
      {
        msgtype: 'm.text',
        body: '```\nnpm test\n```',
        format: 'org.matrix.custom.html',
        formatted_body: '<pre><code>npm test\n</code></pre>',
      },
    ],
  ])('saved without a change, %s sends no edit', async (_name, content) => {
    const edited = await resave(content);
    expect(edited).toBeDefined();
    expect(isUnchanged(content, edited!)).toBe(true);
  });

  it.each([
    'Reference[^n]\n\n[^n]: Source',
    '<details><summary>Title</summary>\n\nBody\n</details>',
    '| a | b |\n|:---|---:|\n| __one__ | two |',
    '~~~ts\nconst x = 1;\n~~~\n\n---',
    '[site][url]\n\n[url]: https://example.org',
  ])('opens its own formatted message as exact Markdown source: %s', async (body) => {
    const composed = await getEditedContent(
      editorWith(
        body.split('\n').map((text) => ({
          type: 'paragraph',
          children: [{ text }],
        }))
      ),
      true,
      'm.text',
      ME
    );
    expect(composed).toHaveProperty('formatted_body');
    const document = getEditorDocument(composed!, true);
    expect(document.map((line) => ('children' in line ? line.children[0] : undefined))).toEqual(
      body.split('\n').map((text) => ({ text }))
    );
    expect(isUnchanged(composed!, (await resave(composed!))!)).toBe(true);
  });

  it.each(['<p><b>Before</b></p>', '<b>Before</b>'])(
    'imports foreign HTML with a thematic break after %s',
    async (before) => {
      const html = `${before}\n<hr><p>After</p>`;
      const edited = await resave({
        msgtype: 'm.text',
        body: 'fallback',
        format: 'org.matrix.custom.html',
        formatted_body: html,
      });
      expect(edited?.body).toBe('**Before**\n\n---\nAfter');
      expect(edited?.formatted_body).toContain('<p><strong>Before</strong></p>\n<hr');
    }
  );

  it('imports a Matrix link as a pill, even when Markdown would render the same link', async () => {
    const body = 'cc [Ada](https://matrix.to/#/@ada:example.org)';
    const html = getMarkdownEngine()!.renderComposerMarkdown(body).trimEnd();
    const edited = await resave({
      msgtype: 'm.text',
      body,
      format: 'org.matrix.custom.html',
      formatted_body: html,
    });
    expect(edited?.body).toBe('cc Ada');
    expect(edited?.['m.mentions']).toEqual({ user_ids: ['@ada:example.org'] });
    expect(edited?.formatted_body).toBe(html);
  });

  const ada = '<a href="https://matrix.to/#/@ada:example.org">Ada</a>';

  it.each([
    ada,
    '<img data-mx-emoticon src="mxc://example.org/smile" alt=":smile:">',
    '<span data-mindroom-paste-marker="true">[[mindroom-paste:{"v":1,"id":"paste-a3f19c","chars":11,"file":"mindroom-paste-a3f19c.txt"}]]</span>',
  ])('recognizes a valid editor atom under a block and mark: %s', (atom) => {
    expect(htmlHasEditorAtoms(`<blockquote><p><strong>${atom}</strong></p></blockquote>`)).toBe(
      true
    );
  });

  it.each([
    '<a href="https://matrix.to/#/@ada%:example.org">Ada</a>',
    '<span data-mx-emoticon>Not an image</span>',
    '<img data-mx-emoticon alt=":smile:">',
    '<img data-mx-emoticon src="https://example.org/smile" alt=":smile:">',
    '<img data-mx-emoticon src="mxc://example.org" alt=":smile:">',
    '<span data-mindroom-paste-marker="true">Not a marker</span>',
  ])('does not treat malformed markup as an editor atom: %s', (html) => {
    expect(htmlHasEditorAtoms(`<p>${html}</p>`)).toBe(false);
  });

  it('imports an atom in a details title without losing its surrounding HTML', () => {
    const html = `<details open><summary><strong>Hi ${ada}!</strong></summary><p>Body</p></details>`;
    expect(htmlToEditorInput(html, true)[0]).toMatchObject({
      children: [
        { text: '<details open><summary><strong>Hi ' },
        { type: 'mention', id: '@ada:example.org' },
        { text: '!</strong></summary>' },
      ],
    });
  });

  const resaveWithMention = (html: string) =>
    resave({
      msgtype: 'm.text',
      body: 'Ada',
      format: 'org.matrix.custom.html',
      formatted_body: html,
    });

  it.each([
    ['blockquote', '<p>Quoted text</p>', '> Quoted text'],
    ['ul', '<li>An item</li>', '- An item'],
    ['ol', '<li>An item</li>', '1. An item'],
  ])('keeps prose outside a %s when importing an edit with a mention', async (tag, inner, line) => {
    const edited = await resaveWithMention(
      `<p>${ada}</p>\n<${tag}>${inner}</${tag}>\n<p>After</p>`
    );
    expect(edited?.body).toBe(`Ada\n\n${line}\n\nAfter`);
    expect(edited?.formatted_body).toBe(
      `<p>${ada}</p>\n<${tag}>\n${inner}\n</${tag}>\n<p>After</p>`
    );
  });

  it('keeps literal HTML syntax when importing an edit with a mention', async () => {
    const html =
      `<p>${ada} &lt;b&gt;literal&lt;/b&gt; &lt;/p&gt; &amp;copy; &amp;#60; &amp;#x41; ` +
      '&lt;!--note--&gt; &lt;!DOCTYPE html&gt; &lt;?note?&gt; &lt;https://example.org&gt;</p>\n' +
      '<p>&lt;details&gt;</p>';
    const edited = await resaveWithMention(html);
    expect(edited).toMatchObject({
      body:
        String.raw`Ada \<b>literal\</b> \</p> \&copy; \&#60; \&#x41; \<!--note--> \<!DOCTYPE html> \<?note?> \<https://example.org>` +
        '\n\n\\<details>',
      formatted_body: html,
    });
    expect(await resave(edited!)).toEqual(edited);
  });

  it.each([
    'https://example.com/search?q=x&page=2',
    'https://example.com/search?q=x&copy;=2&page=2',
  ])('keeps ordinary prose and the literal URL %s in an edit with a mention', async (url) => {
    const html = `<p>${ada} Q&amp;A, a &lt; b: ${url.replaceAll('&', '&amp;')} &lt;b&gt; &amp;copy;</p>`;
    expect(await resaveWithMention(html)).toMatchObject({
      body: `Ada Q&A, a < b: ${url} ` + String.raw`\<b> \&copy;`,
      formatted_body: html,
    });
  });

  it('preserves an explicit link whose URL ends in entity-like text', async () => {
    const url = 'https://example.org/?a=1&copy;';
    const escaped = url.replaceAll('&', '&amp;');
    const html = `<p>${ada} <a href="${escaped}">${escaped}</a></p>`;
    expect(await resaveWithMention(html)).toMatchObject({
      body: `Ada ${url}`,
      formatted_body: html,
    });
  });

  it.each(['<p>After the table</p>', 'After the table'])(
    'keeps an aligned table separate from following prose: %s',
    async (prose) => {
      const edited = await resaveWithMention(
        `<p>${ada}</p>\n<table><thead><tr><th align="left">Left</th>` +
          '<th align="center">Center</th><th align="right">Right</th></tr></thead>' +
          `<tbody><tr><td>A</td><td>B</td><td>C</td></tr></tbody></table>\n${prose}`
      );
      expect(edited?.body).toContain('| :--- | :---: | ---: |');
      expect(edited?.formatted_body).toContain(ada);
      expect(edited?.formatted_body).toContain('<th align="left">Left</th>');
      expect(edited?.formatted_body).toContain('<th align="center">Center</th>');
      expect(edited?.formatted_body).toContain('<th align="right">Right</th>');
      expect(edited?.formatted_body).toContain('</table>\n<p>After the table</p>');
    }
  );

  it('does not append a blank editor line after a terminal table', async () => {
    const html = `<p>${ada}</p>\n<table><thead><tr><th>Header</th></tr></thead></table>`;
    expect(htmlToEditorInput(html, true).at(-1)).toMatchObject({ children: [{ text: '| --- |' }] });
    expect((await resaveWithMention(html))?.body).toBe('Ada\n\n| Header |\n| --- |');
  });

  it.each(['a|b', String.raw`a\|b`, String.raw`a\\|b`])(
    'keeps pipes and literal backslashes in table text and code: %s',
    async (text) => {
      const edited = await resaveWithMention(
        `<p>${ada}</p>\n<table><thead><tr><th>Text</th><th>Code</th></tr></thead>` +
          `<tbody><tr><td>${text}</td><td><code>${text}</code></td></tr></tbody></table>`
      );
      expect(edited?.formatted_body).toContain(`<td>${text}</td>\n<td><code>${text}</code></td>`);
      expect(await resave(edited!)).toEqual(edited);
    }
  );

  it.each([
    ['', '```', '````'],
    [' data-md="```"', '```', '````'],
    [' data-md="~~~"', '```', '~~~'],
    [' data-md="~~~"', '~~~~', '~~~~~'],
  ])('imports fenced code safely after a mention (%s, %s)', async (marker, code, fence) => {
    const edited = await resaveWithMention(
      `<p>${ada}</p>\n<pre${marker}><code class="language-text">${code}\n</code></pre>\n<p>After code</p>`
    );
    expect(edited?.body).toContain(`${fence}text\n${code}\n${fence}\nAfter code`);
    expect(edited?.formatted_body).toContain(ada);
    expect(edited?.formatted_body).toContain(
      `<pre><code class="language-text">${code}\n</code></pre>\n<p>After code</p>`
    );
  });

  it('keeps an ordinary MXC image and its literal alt text in an edit with a mention', async () => {
    const image = '<img src="mxc://example.org/diagram" alt="Diagram [v2] *draft*" />';
    const edited = await resaveWithMention(`<p>${ada} ${image}</p>`);
    expect(edited?.['m.mentions']).toEqual({ user_ids: ['@ada:example.org'] });
    expect(edited?.formatted_body).toBe(`<p>${ada} ${image}</p>`);
  });

  it.each([
    'https://matrix.to/#/@ada%:example.org',
    'https://matrix.to/#/!room:example.org/$bad%E0',
  ])('imports a malformed Matrix permalink as an ordinary link: %s', async (href) => {
    const html = `<p><a href="${href}">Ada</a></p>`;
    expect(htmlToEditorInput(html)).toEqual([
      expect.objectContaining({
        children: [{ text: '' }, expect.objectContaining({ type: 'link', href }), { text: '' }],
      }),
    ]);
    const edited = await resave({
      msgtype: 'm.text',
      body: 'Ada',
      format: 'org.matrix.custom.html',
      formatted_body: html,
    });
    expect(edited?.formatted_body).toContain('<a href=');
    expect(edited?.['m.mentions']).toEqual({});
  });

  it.each(['`starting', 'ending`', ' spaced ', '``two`` and `one`'])(
    'quotes imported inline code without losing surrounding content: %s',
    async (code) => {
      const html = `<p>see <code>${code}</code> here</p>`;
      const edited = await resave({
        msgtype: 'm.text',
        body: 'see code here',
        format: 'org.matrix.custom.html',
        formatted_body: html,
      });
      expect(edited?.formatted_body).toBe(html);
    }
  );

  it('a changed text is an edit', async () => {
    const content = { msgtype: 'm.text', body: 'Hello there' };
    const editor = editorWith(getEditorDocument(content, true));
    editor.children = [{ type: 'paragraph', children: [{ text: 'Hello again' }] }];
    expect(isUnchanged(content, (await getEditedContent(editor, true, 'm.text', ME))!)).toBe(false);
  });

  it('preserves existing matrix.to room and event hrefs when resaving on native', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    for (const content of [
      {
        msgtype: 'm.text',
        body: 'see #harbor:example.org',
        format: 'org.matrix.custom.html',
        formatted_body:
          '<p>see <a href="https://matrix.to/#/%23harbor:example.org">#harbor:example.org</a></p>',
      },
      {
        msgtype: 'm.text',
        body: 'see event',
        format: 'org.matrix.custom.html',
        formatted_body:
          '<p>see <a href="https://matrix.to/#/!harbor:example.org/$e1?via=example.org">event</a></p>',
      },
    ]) {
      const edited = await resave(content);
      expect(edited).toBeDefined();
      expect(edited?.formatted_body).toBe(content.formatted_body);
      expect(isUnchanged(content, edited!)).toBe(true);
    }
  });
});
