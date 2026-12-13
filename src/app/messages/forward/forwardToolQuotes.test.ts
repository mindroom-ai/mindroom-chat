// @vitest-environment jsdom

import { expect, it } from 'vitest';
import { sanitizeContent } from '../../matrix/protocol/untrustedContent';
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
        events: [{ type: 'tool_call_completed', tool_name: 'sample_check', body_line: 0, at: 0 }],
      },
    },
    true
  );

it('forwards rich text from a v3 tool reply like the same message without tool calls', () => {
  const body = '- **Plan**\n- [Guide](https://example.org/guide)\n\nRun `demo`.';
  const control = {
    msgtype: 'm.text',
    body,
    format: 'org.matrix.custom.html',
    formatted_body:
      '<ul><li><strong>Plan</strong></li><li><a href="https://example.org/guide">Guide</a></li></ul>\n' +
      '<p>Run <code>demo</code>.</p>',
  };
  const draft = '<think>Synthetic draft</think>';
  const restored = sanitizeContent(
    {
      ...control,
      body: `${draft}\n\n${body}`,
      formatted_body: draft + control.formatted_body.replace('<a ', '<a onclick="synthetic()" '),
      'io.mindroom.tool_trace': {
        version: 3,
        events: [
          {
            type: 'tool_call_completed',
            tool_name: 'sample_lookup',
            body_line: 2,
            at: 1,
            args_preview: 'synthetic arguments',
            result_preview: 'synthetic result',
          },
          { type: 'tool_call_started', tool_name: 'sample_check', body_line: 5, at: 2 },
        ],
      },
      'io.mindroom.reasoning': 'synthetic reasoning',
      'm.mentions': { room: true },
    },
    true
  );
  expect(restored.body).toContain('🔧 `sample_check` [2] ⏳');
  expect(restored.formatted_body).toContain('<p>🔧 <code>sample_lookup</code> [1]</p>');
  const forward = prepare(restored);
  // Restored marker paragraphs add a newline of insignificant HTML block whitespace.
  const formatted_body = String(forward.content.formatted_body).replace('\n\n', '\n');
  expect({ ...forward, content: { ...forward.content, formatted_body } }).toEqual({
    previewBody: body,
    content: {
      msgtype: 'm.text',
      body: `> ${body.replaceAll('\n', '\n> ')}`,
      format: 'org.matrix.custom.html',
      formatted_body: `<blockquote>${control.formatted_body}</blockquote>`,
      'm.mentions': {},
      'io.mindroom.exact_mentions': true,
    },
  });
});

it('keeps the rich tail of a paragraph shared with consecutive tool markers', () => {
  const content = {
    msgtype: 'm.text',
    body: '🔧 `sample_a` [1]\n🔧 `sample_b` [2] ⏳\n**Show** `<plan>`.',
    format: 'org.matrix.custom.html',
    formatted_body:
      '<p data-md="synthetic marker metadata">🔧 <code>sample_a</code> [1]<br>' +
      '🔧 <code>sample_b</code> [2] ⏳<br><strong>Show</strong> <code>&lt;plan&gt;</code>.</p>',
  };
  expect(prepare(content).content).toMatchObject({
    body: '> **Show** `<plan>`.',
    formatted_body:
      '<blockquote><p><strong>Show</strong> <code>&lt;plan&gt;</code>.</p></blockquote>',
  });
});

it('quotes literally when reasoning was stripped only from the plain body', () => {
  const content = restoreToolReply(
    '<think>Synthetic draft</think>\n\nAnswer',
    '<p>&lt;think&gt;Synthetic draft&lt;/think&gt;</p><p><strong>Answer</strong></p>'
  );
  expect(prepare(content)).toMatchObject({
    previewBody: 'Answer',
    content: {
      body: '> Answer',
      formatted_body:
        '<blockquote><p><span style="white-space:pre-wrap">Answer</span></p></blockquote>',
    },
  });
});

it.each([undefined, '<p>🔧 <code>sample_check</code> [1] ⏳<br><br></p>\n'])(
  'quotes literally when stripping markers leaves no rich content: %s',
  (formatted_body) => {
    const body = '**Show** `<plan>`.';
    const content = {
      msgtype: 'm.text',
      body: `🔧 \`sample_check\` [1] ⏳\n\n${body}`,
      ...(formatted_body && { format: 'org.matrix.custom.html', formatted_body }),
    };
    expect(prepare(content).content).toMatchObject({
      body: `> ${body}`,
      formatted_body:
        '<blockquote><p><span style="white-space:pre-wrap">**Show** `&lt;plan&gt;`.</span></p></blockquote>',
    });
  }
);

it('quotes the Markdown image literally when sanitization leaves an empty paragraph', () => {
  const body = '![Diagram](https://example.org/diagram.png)';
  const content = restoreToolReply(
    body,
    '<p><img src="https://example.org/diagram.png" alt="Diagram"></p>'
  );
  expect(prepare(content).content).toMatchObject({
    body: `> ${body}`,
    formatted_body: `<blockquote><p><span style="white-space:pre-wrap">${body}</span></p></blockquote>`,
  });
});

it.each([
  ['![Diagram](mxc://example.org/diagram)', '<p><img src="mxc://example.org/diagram" /></p>'],
  ['$x^2$', '<p><span data-mx-maths="x^2"></span></p>'],
  ['---', '<hr />'],
])('keeps rich quotes with visible non-text content: %s', (body, html) => {
  expect(prepare(restoreToolReply(body, html)).content.formatted_body).toBe(
    `<blockquote>${html}</blockquote>`
  );
});

it.each([
  ['<p>[!WARNING]</p>', '<p><span>[!WARNING]</span></p>'],
  ['[!WARNING]<br>', '<span>[!WARNING]</span><br>'],
])('keeps a leading alert marker literal in a rich quote: %s', (opening, literal) => {
  const rest = '<p><strong>Sample</strong> details.</p>';
  const content = restoreToolReply('[!WARNING]\n\n**Sample** details.', opening + rest);
  expect(prepare(content).content).toMatchObject({
    body: '> [!WARNING]\n> \n> **Sample** details.',
    formatted_body: `<blockquote>${literal}${rest}</blockquote>`,
  });
});

it('uses a literal quote if the recovered rich HTML with a note exceeds the send limit', () => {
  const content = {
    msgtype: 'm.text',
    body: '🔧 `sample_lookup` [1]\n\nGuide',
    format: 'org.matrix.custom.html',
    formatted_body:
      '<p>🔧 <code>sample_lookup</code> [1]</p>' +
      `<p><a href="https://example.org/${'x'.repeat(38_500)}">Guide</a></p>`,
  };
  const note = 'x'.repeat(1000);
  expect(prepare(content, note).content).toMatchObject({
    body: `${note}\n\n> Guide`,
    formatted_body: `<p>${note}</p><blockquote><p><span style="white-space:pre-wrap">Guide</span></p></blockquote>`,
  });
});
