// @vitest-environment jsdom

import { createEditor, Transforms } from 'slate';
import { expect, it } from 'vitest';
import { withInlineElements } from '../../editor/utils';
import toolPositions from '../../matrix/protocol/__fixtures__/tool-positions-v1.json';
import { sanitizeContent } from '../../matrix/protocol/untrustedContent';
import { getMessageBodyUrls } from '../content/bodyUrls';
import { getEditedContent, getEditorDocument } from '../edit/editorContent';
import { prepareForwardContent } from './forwardContent';

const prepare = (content: Record<string, unknown>, note = '') =>
  prepareForwardContent(
    { kind: 'text', msgtype: 'm.text', content },
    { sourceEncrypted: false, toolRows: true, note }
  );

const restoreToolReply = (body: string, formatted_body: string) =>
  sanitizeContent(
    {
      msgtype: 'm.text',
      body,
      format: 'org.matrix.custom.html',
      formatted_body,
      'io.mindroom.tool_trace': {
        version: 3,
        events: [
          {
            type: 'tool_call_completed',
            tool_name: 'sample_check',
            body_line: 0,
            at: 0,
            args_preview: 'synthetic arguments',
            result_preview: 'synthetic result',
          },
        ],
      },
      'io.mindroom.reasoning': { text: 'synthetic reasoning' },
      'm.mentions': { room: true },
    },
    true
  );

const richBody = [
  '- **Plan** with Ada',
  '- [Guide](https://example.org/guide)',
  '',
  'Run `demo`:',
  '',
  '```sh',
  '  echo hello',
  '```',
];
const richHtml =
  '<ul><li><strong>Plan</strong> with <a href="https://matrix.to/#/@ada:example.org">Ada</a></li>' +
  '<li><a href="https://example.org/guide" onclick="sample()">Guide</a></li></ul>' +
  '<p>Run <code>demo</code>:</p><pre><code class="language-sh">  echo hello\n</code></pre>';
const richReply = () => restoreToolReply(richBody.join('\n'), richHtml);
const quotedRichBody = richBody.map((line) => `> ${line}`).join('\n');

it('sends visible v3 formatting without forwarding tool or reasoning metadata', () => {
  const restored = richReply();
  expect(restored.body).toContain('🔧 `sample_check` [1]');
  expect(restored.formatted_body).toContain('<p>🔧 <code>sample_check</code> [1]</p>');
  expect(prepare(restored, '!help')).toEqual({
    previewBody: richBody.join('\n'),
    content: {
      msgtype: 'm.text',
      body: `> !help\n\n${quotedRichBody}`,
      format: 'org.matrix.custom.html',
      formatted_body:
        '<blockquote><p><span style="white-space:pre-wrap">!help</span></p></blockquote>' +
        `<blockquote>${richHtml.replace(' onclick="sample()"', '')}</blockquote>`,
      'm.mentions': {},
      'io.mindroom.exact_mentions': true,
      'io.mindroom.edit_as_source': true,
    },
  });
});

it.each([false, true])(
  'edits a forward note without pinging Ada or losing fence source (Markdown: %s)',
  (markdown) => {
    const { content } = prepare(richReply(), 'Sample note');
    const editor = withInlineElements(createEditor());
    editor.children = getEditorDocument(content, markdown);
    Transforms.insertText(editor, 'Updated ', { at: { path: [0, 0], offset: 0 } });

    const edited = getEditedContent(editor, markdown, 'm.text');
    expect(edited?.body).toBe(`Updated Sample note\n\n${quotedRichBody}`);
    expect(edited?.['m.mentions']).toEqual({});
  }
);

it('keeps the list and the exact code from the shared backend wire fixture', () => {
  const fixture = toolPositions.cases.find(({ name }) =>
    name.startsWith('a list and a code block')
  );
  if (!fixture?.wire) throw new Error('Expected the shared v3 list and code fixture');
  const { body, formatted_body, at, body_line } = fixture.wire;
  const restored = sanitizeContent(
    {
      msgtype: 'm.text',
      format: 'org.matrix.custom.html',
      body,
      formatted_body,
      'io.mindroom.tool_trace': {
        version: 3,
        events: fixture.sent.events.map((event, index) => ({
          ...event,
          at: at[index],
          body_line: body_line[index],
        })),
      },
    },
    true
  );
  const forward = prepare(restored);
  expect(forward.previewBody).toBe('Steps:\n\n- one\n- two\n\n```\nx\n\ny\n```\n\nDone.');
  const quote = document.createElement('template');
  quote.innerHTML = String(forward.content.formatted_body);
  expect(
    [...quote.content.querySelectorAll('blockquote > ul > li')].map((li) => li.textContent)
  ).toEqual(['one', 'two']);
  expect(quote.content.querySelector('blockquote > pre > code')?.textContent).toBe('x\n\ny\n');
  expect(quote.content.textContent).not.toContain('🔧');
});

it.each([
  [
    '<think>Draft</think>\n\n**Answer**',
    '<p>&lt;think&gt;Draft&lt;/think&gt;</p><p><strong>Answer</strong></p>',
    '**Answer**',
  ],
  [
    '<think>Draft</think>\n\n**Answer**',
    '<think>Draft</think><p><strong>Answer</strong></p>',
    '**Answer**',
  ],
  ['[!WARNING]\nDetails', '<p>[!WARNING]</p><p>Details</p>', '[!WARNING]|Details'],
  [
    '![Diagram](https://example.org/sample.png)',
    '<p><img src="https://example.org/sample.png" alt="Diagram"></p>',
    '![Diagram](https://example.org/sample.png)',
  ],
])('keeps unsafe or invisible recovery literal: %s / %s', (body, html, literal) => {
  const { content } = prepare(restoreToolReply(body, html));
  expect(content.formatted_body).toBe(
    `<blockquote><p>${literal
      .split('|')
      .map((line) => `<span style="white-space:pre-wrap">${line}</span>`)
      .join('<br>')}</p></blockquote>`
  );
  expect(content).not.toHaveProperty('io.mindroom.edit_as_source');
});

it('preserves the literal image reference and its preview URL alongside a caption', () => {
  const url = 'https://example.org/sample.png';
  const image = `![Diagram](${url})`;
  const { content } = prepare(
    restoreToolReply(`Chart:\n\n${image}`, `<p>Chart:</p><p><img src="${url}" alt="Diagram"></p>`)
  );

  expect(content.formatted_body).toBe(
    '<blockquote><p><span style="white-space:pre-wrap">Chart:</span><br><br>' +
      `<span style="white-space:pre-wrap">${image}</span></p></blockquote>`
  );
  expect(getMessageBodyUrls(content)).toEqual([url]);
  expect(content).not.toHaveProperty('io.mindroom.edit_as_source');
});

it('keeps configured link destinations in v3 quotes without allowing forbidden schemes', () => {
  const link = 'obsidian://open?vault=Demo&file=Notes';
  const escaped = link.replace('&', '&amp;');
  const forbidden = 'data:text/plain,example';
  const body = `[Project notes](${link}) and [Sample](${forbidden})`;
  const html = `<p><a href="${escaped}">Project notes</a> and <a href="${forbidden}">Sample</a></p>`;
  const options = { sourceEncrypted: false, toolRows: true, linkSchemes: ['obsidian', 'data'] };
  const { content } = prepareForwardContent(
    { kind: 'text', msgtype: 'm.text', content: restoreToolReply(body, html) },
    options
  );

  expect(content.body).toBe(`> ${body}`);
  expect(content.formatted_body).toBe(
    `<blockquote><p><a href="${escaped}">Project notes</a> and <a>Sample</a></p></blockquote>`
  );
});

it('does not try to recover HTML shared by a legacy marker and visible text', () => {
  const { content } = prepare({
    msgtype: 'm.text',
    body: '🔧 `sample_check` [1]\n**Answer**',
    format: 'org.matrix.custom.html',
    formatted_body: '<p>🔧 <code>sample_check</code> [1]<br><strong>Answer</strong></p>',
  });
  expect(content.body).toBe('> **Answer**');
  expect(content.formatted_body).toBe(
    '<blockquote><p><span style="white-space:pre-wrap">**Answer**</span></p></blockquote>'
  );
  expect(content).not.toHaveProperty('io.mindroom.edit_as_source');
});

it('uses a literal quote when adding the edit hint would make an otherwise fitting event too large', () => {
  const note = 'N';
  // The rich event is 39,978 bytes before the hint and 40,012 with it.
  const path = 'x'.repeat(39_750);
  const { content } = prepare(
    restoreToolReply('Guide', `<p><a href="https://example.org/${path}">Guide</a></p>`),
    note
  );
  expect(content.body).toBe('N\n\n> Guide');
  expect(content.formatted_body).toBe(
    '<p>N</p><blockquote><p><span style="white-space:pre-wrap">Guide</span></p></blockquote>'
  );
  expect(content).not.toHaveProperty('io.mindroom.edit_as_source');
});
