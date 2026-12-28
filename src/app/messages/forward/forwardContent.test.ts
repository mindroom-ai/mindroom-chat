// @vitest-environment jsdom

import { EventStatus, MatrixEvent } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { makeUiEvent, makeUiRoom, viewerId } from '../../ui-actions/testUtils';
import backendBodies from '../__fixtures__/backendToolMarkerBodies.json';
import {
  buildForwardContent,
  ForwardError,
  getForwardSource,
  isEncryptedForwardSource,
  prepareForwardContent,
} from './forwardContent';

const plain = { sourceEncrypted: false };
const noMentions = { 'm.mentions': {}, 'io.mindroom.exact_mentions': true };
const literalQuote = (...escapedLines: string[]): string => {
  const lines = escapedLines.map(
    (line) => line && `<span style="white-space:pre-wrap">${line}</span>`
  );
  return `<blockquote><p>${lines.join('<br>')}</p></blockquote>`;
};
const quotedLines = (body: string) => `> ${body.replace(/\r?\n/g, '$&> ')}`;
const get = (fields: Record<string, unknown>) =>
  getForwardSource(makeUiRoom().room, makeUiEvent({}, fields));

it('forwards notices as quoted text visible in Compact view', () => {
  const { room } = makeUiRoom();
  const source = get({ content: { msgtype: 'm.notice', body: 'Agent report' } })!;
  const content = buildForwardContent(source, plain);
  expect(content).toEqual({
    msgtype: 'm.text',
    body: '> Agent report',
    format: 'org.matrix.custom.html',
    formatted_body: literalQuote('Agent report'),
    ...noMentions,
  });
  const forwarded = makeUiEvent({}, { sender: viewerId, content });
  expect(isZeroReplyStandaloneThreadRootEvent(forwarded, Date.now(), room)).toBe(true);
});

it('does not offer approval notices as forward sources, like legacy cards', () => {
  const content = { msgtype: 'm.notice', body: 'Approval requested' };
  expect(get({ type: 'io.mindroom.tool_approval', content })).toBeUndefined();
  expect(get({ content: { ...content, 'io.mindroom.tool_approval': true } })).toBeUndefined();
});

it('quotes plain text with line breaks, blank lines and escaped HTML, plus a caption', () => {
  const body = 'First line\r\n\r\n<script> & > last line';
  const note = 'For review & feedback\nThank you';
  const source = get({ content: { msgtype: 'm.text', body } })!;
  expect(prepareForwardContent(source, { ...plain, note })).toEqual({
    previewBody: body,
    content: {
      msgtype: 'm.text',
      body: `${note}\n\n${quotedLines(body)}`,
      format: 'org.matrix.custom.html',
      formatted_body: `<p>For review &amp; feedback<br>Thank you</p>${literalQuote('First line', '', '&lt;script&gt; &amp; &gt; last line')}`,
      ...noMentions,
    },
  });
});

it.each(['x'.repeat(21_000), '&'.repeat(8_000)].map((body) => ({ body, size: body.length })))(
  'falls back to plain quoting if generated HTML would make a $size-character message too large',
  ({ body }) => {
    const source = get({ content: { msgtype: 'm.text', body } })!;
    expect(buildForwardContent(source, { ...plain, note: '!review later' })).toEqual({
      msgtype: 'm.text',
      body: `> !review later\n\n> ${body}`,
      ...noMentions,
    });
  }
);

it('still rejects a quoted plain body that exceeds the byte limit on its own', () => {
  const source = get({ content: { msgtype: 'm.text', body: '世'.repeat(14_000) } })!;
  expect(() => buildForwardContent(source, plain)).toThrow('tooLarge');
});

it('does not forward collapsed reasoning from a federated agent in preview or on the wire', () => {
  const { room } = makeUiRoom();
  const event = makeUiEvent(
    {},
    {
      sender: '@mindroom_assistant:remote.example',
      content: {
        msgtype: 'm.text',
        body: 'Internal draft\n\nFinal answer',
        format: 'org.matrix.custom.html',
        formatted_body: '<think>Internal draft</think><p>Final answer</p>',
      },
    }
  );
  const toolRows = isTrustedMindroomAgent(event.getSender(), viewerId, room);
  expect(toolRows).toBe(false);
  const { content, previewBody } = prepareForwardContent(getForwardSource(room, event)!, {
    ...plain,
    toolRows,
  });
  expect(previewBody).toBe('Final answer');
  expect(content).toMatchObject({
    body: '> Final answer',
    formatted_body: '<blockquote><p>Final answer</p></blockquote>',
  });
});

it.each([
  ['m.text', '/cancel_job all'],
  ['m.text', '!schedule tomorrow'],
  ['m.notice', '!cancel_job all'],
  ['m.emote', '/goal finish this'],
  ['m.text', '🎤 /cancel_job all'],
])('quotes a forwarded %s that looks like a command: %s', (msgtype, body) => {
  const source = get({ content: { msgtype, body } })!;
  expect(buildForwardContent(source, { ...plain, note: '!review later' })).toMatchObject({
    body: `> !review later\n\n> ${body}`,
    formatted_body: `${literalQuote('!review later')}${literalQuote(body)}`,
  });
});

it('quotes a command-shaped note as well as the forwarded text and preserves CRLF', () => {
  const source = get({
    content: {
      msgtype: 'm.text',
      body: '\r\nForward me\r\nSecond line',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>Forward me<br>Second line</p>',
    },
  })!;
  expect(buildForwardContent(source, { ...plain, note: '!answer yes' })).toMatchObject({
    body: '> !answer yes\n\n> \r\n> Forward me\r\n> Second line',
    formatted_body: `${literalQuote('!answer yes')}<blockquote><p>Forward me<br />Second line</p></blockquote>`,
  });
});

it('resolves the latest readable edit and forwards only cleaned content with an escaped single-event note', () => {
  const { room } = makeUiRoom();
  const event = makeUiEvent({}, { content: { msgtype: 'm.text', body: 'Old' } });
  const latest = {
    msgtype: 'm.text',
    body: '> <@private:example.org> private fallback\n\nEdited',
    format: 'org.matrix.custom.html',
    formatted_body:
      '<mx-reply><blockquote><a href="https://matrix.to/#/!private:example.org">Private Room</a></blockquote></mx-reply><p><b>Edited</b></p>',
    'm.mentions': { room: true },
    'm.relates_to': { 'm.in_reply_to': { event_id: '$private' } },
    'io.mindroom.file': { url: 'mxc://example.org/private' },
    sender: '@private:example.org',
    room_id: '!private:example.org',
    room_alias: '#private:example.org',
  };
  event.makeReplaced(
    makeUiEvent(
      {},
      {
        event_id: '$edit',
        origin_server_ts: event.getTs() + 1,
        content: {
          msgtype: 'm.text',
          body: '* Edited',
          'm.new_content': latest,
          'm.relates_to': { rel_type: 'm.replace', event_id: event.getId() },
        },
      }
    )
  );
  const source = getForwardSource(room, event)!;
  expect(buildForwardContent(source, { ...plain, note: 'a < b & c' })).toEqual({
    msgtype: 'm.text',
    body: 'a < b & c\n\n> Edited',
    format: 'org.matrix.custom.html',
    formatted_body: '<p>a &lt; b &amp; c</p><blockquote><p><b>Edited</b></p></blockquote>',
    ...noMentions,
  });
  expect(latest['m.mentions']).toEqual({ room: true });
});

const threadRelation = {
  rel_type: 'm.thread',
  event_id: '$root',
  is_falling_back: true,
  'm.in_reply_to': { event_id: '$root' },
};

it.each([
  ['a non-reply with LF', '\n', undefined],
  ['a non-reply with CRLF', '\r\n', undefined],
  ['a thread fallback with LF', '\n', threadRelation],
  ['a thread fallback with CRLF', '\r\n', threadRelation],
])('preserves authored HTML-tag quotations in %s', (_, newline, relation) => {
  const body = ['> <button>Continue</button>', '', 'Next'].join(newline);
  const source = get({
    content: { msgtype: 'm.text', body, ...(relation && { 'm.relates_to': relation }) },
  })!;
  expect(buildForwardContent(source, plain).body).toBe(
    ['> > <button>Continue</button>', '> ', '> Next'].join(newline)
  );
});

it('preserves reply-shaped quotations without a reply relation or mx-reply block', () => {
  const body = '> <@alice:example.org> Quoted message\r\n\r\nMy text';
  const source = get({ content: { msgtype: 'm.text', body } })!;
  expect(buildForwardContent(source, plain).body).toBe(
    '> > <@alice:example.org> Quoted message\r\n> \r\n> My text'
  );
});

it('strips an edited reply fallback when only the original event has the reply relation', () => {
  const { room } = makeUiRoom();
  const event = makeUiEvent(
    {},
    {
      content: {
        msgtype: 'm.text',
        body: '> <@alice:example.org> Quoted message\n\nMy reply',
        'm.relates_to': { 'm.in_reply_to': { event_id: '$parent' } },
      },
    }
  );
  event.makeReplaced(
    makeUiEvent(
      {},
      {
        event_id: '$edit',
        origin_server_ts: event.getTs() + 1,
        content: {
          msgtype: 'm.text',
          body: '* Edited reply',
          'm.new_content': {
            msgtype: 'm.text',
            body: '> <@alice:example.org> Quoted message\r\n\r\nEdited reply',
          },
          'm.relates_to': { rel_type: 'm.replace', event_id: event.getId() },
        },
      }
    )
  );
  const source = getForwardSource(room, event)!;
  expect(buildForwardContent(source, plain).body).toBe('> Edited reply');
});

it.each(['LF', 'CRLF'])('strips an attributable plain-text reply fallback with %s', (ending) => {
  const newline = ending === 'CRLF' ? '\r\n' : '\n';
  const body = ['> <@alice:example.org> Quoted message', '> Second line', '', 'My reply'].join(
    newline
  );
  const source = get({
    content: { msgtype: 'm.text', body, 'm.relates_to': threadRelation },
  })!;
  expect(buildForwardContent(source, plain)).toEqual({
    msgtype: 'm.text',
    body: '> My reply',
    format: 'org.matrix.custom.html',
    formatted_body: literalQuote('My reply'),
    ...noMentions,
  });
});

it.each([false, true])('preserves authored thread quotations (formatted: %s)', (formatted) => {
  const body = '> Proposed deadline\r\n\r\nI agree';
  const html = '<blockquote>Proposed deadline</blockquote><p>I agree</p>';
  const formatting = formatted ? { format: 'org.matrix.custom.html', formatted_body: html } : {};
  const source = get({
    content: { msgtype: 'm.text', body, ...formatting, 'm.relates_to': threadRelation },
  })!;
  expect(buildForwardContent(source, plain)).toEqual({
    msgtype: 'm.text',
    body: '> > Proposed deadline\r\n> \r\n> I agree',
    format: 'org.matrix.custom.html',
    formatted_body: formatted
      ? `<blockquote>${html}</blockquote>`
      : literalQuote('&gt; Proposed deadline', '', 'I agree'),
    ...noMentions,
  });
});

it.each([
  '> Private fallback\r\n> Second line\r\n\r\n',
  '> Private fallback\n>\n> Another paragraph\n\n',
])(
  'strips a senderless reply fallback when the HTML has a matching mx-reply block: %j',
  (fallback) => {
    const source = get({
      content: {
        msgtype: 'm.text',
        body: `${fallback}I agree`,
        format: 'org.matrix.custom.html',
        formatted_body:
          '<mx-reply><blockquote>Private fallback</blockquote></mx-reply><p>I agree</p>',
      },
    })!;
    expect(buildForwardContent(source, plain)).toEqual({
      msgtype: 'm.text',
      body: '> I agree',
      format: 'org.matrix.custom.html',
      formatted_body: '<blockquote><p>I agree</p></blockquote>',
      ...noMentions,
    });
  }
);

it('strips internal reasoning and tool markers from both text and HTML', () => {
  const body = '<think>Internal reasoning</think>\n\n🔧 `read_file` [1]\n\nHere is the result.';
  const source = get({
    content: {
      msgtype: 'm.text',
      body,
      format: 'org.matrix.custom.html',
      formatted_body:
        '<think>Internal reasoning</think><p>🔧 <code>read_file</code> [1]</p><p>Here is the result.</p>',
    },
  })!;
  expect(buildForwardContent(source, { ...plain, toolRows: true })).toEqual({
    msgtype: 'm.text',
    body: '> Here is the result.',
    format: 'org.matrix.custom.html',
    formatted_body: literalQuote('Here is the result.'),
    ...noMentions,
  });
});

it.each([
  '<think>outer <think>inner</think> trailing</think>',
  '<THINK>outer <analysis mode="private">inner</ANALYSIS> trailing</think>',
])('strips nested agent blocks from both text and HTML: %s', (block) => {
  const source = get({
    content: {
      msgtype: 'm.text',
      body: `${block} final`,
      format: 'org.matrix.custom.html',
      formatted_body: `${block}<p>final</p>`,
    },
  })!;
  expect(buildForwardContent(source, { ...plain, toolRows: true })).toMatchObject({
    body: '>  final',
    formatted_body: '<blockquote><p>final</p></blockquote>',
  });
});

const mismatchedDraft = '<plan>Private draft <analysis>Private detail</plan>';

it.each([
  ['Final answer', `${mismatchedDraft}<p>Final answer</p>`],
  [
    'Final answer\n\n<plan>Private draft <analysis>Private detail',
    '<p>Final answer</p><plan>Private draft <analysis>Private detail',
  ],
])('drops malformed reasoning subtrees without exposing them in either body: %s', (body, html) => {
  const source = get({
    content: {
      msgtype: 'm.text',
      body,
      format: 'org.matrix.custom.html',
      formatted_body: html,
    },
  })!;
  expect(buildForwardContent(source, { ...plain, toolRows: true })).toMatchObject({
    body: '> Final answer',
    formatted_body: '<blockquote><p>Final answer</p></blockquote>',
  });
});

it('forwards the answer when a valid tool row precedes an unclosed reasoning tail', () => {
  const source = get({
    content: {
      msgtype: 'm.text',
      body: '🔧 `read_file` [1]\n\nFinal answer\n\n<plan>Private draft',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>🔧 <code>read_file</code> [1]</p><p>Final answer</p><plan>Private draft',
    },
  })!;
  expect(buildForwardContent(source, { ...plain, toolRows: true })).toEqual({
    msgtype: 'm.text',
    body: '> Final answer',
    format: 'org.matrix.custom.html',
    formatted_body: literalQuote('Final answer'),
    ...noMentions,
  });
});

const fencedExample = '<pre><code>&lt;plan&gt;Example&lt;/plan&gt;</code></pre>';

it.each([
  [
    'list item',
    '- Example:\n\n  ```xml\n  <plan>Example</plan>\n  ```',
    `<ul><li>Example:${fencedExample}</li></ul>`,
  ],
  [
    'blockquote',
    '> ```xml\n> <plan>Example</plan>\n> ```',
    `<blockquote>${fencedExample}</blockquote>`,
  ],
])('preserves literal fenced examples inside a %s', (_, body, formatted_body) => {
  const source = get({
    content: { msgtype: 'm.text', body, format: 'org.matrix.custom.html', formatted_body },
  })!;
  expect(buildForwardContent(source, { ...plain, toolRows: true })).toMatchObject({
    body: quotedLines(body),
    formatted_body: `<blockquote>${formatted_body}</blockquote>`,
  });
});

it.each([
  [`${mismatchedDraft}Final answer`, 'Final answer'],
  ['<plan>Private draft `</plan>` Private detail</plan>Final answer', 'Final answer'],
  ['Final answer<plan title="<">Private draft</plan>', 'Final answer'],
  ['<think />Private draft</think>Final answer', 'Final answer'],
])('does not expose private plain-text blocks or drop surrounding prose: %s', (body, expected) => {
  const source = get({ content: { msgtype: 'm.text', body } })!;
  expect(buildForwardContent(source, { ...plain, toolRows: true }).body).toBe(`> ${expected}`);
});

it.each([
  'Use `<system>` in the prompt.',
  '<plan> marks the start of an XML plan.',
  'Use `<system>literal</system>` in the prompt.',
  'Example:\r\n\r\n```xml\r\n<plan>literal\r\n</plan>\r\n```\r\n\r\nDone.',
  '<think-tank>visible</think> final',
])('preserves visible tag examples in plain text: %j', (body) => {
  const source = get({ content: { msgtype: 'm.text', body } })!;
  expect(buildForwardContent(source, { ...plain, toolRows: true }).body).toBe(quotedLines(body));
});

it.each([false, true])(
  'rejects mixed tool rows and prose wrench icons (formatted: %s)',
  (formatted) => {
    const source = get({
      content: {
        msgtype: 'm.text',
        body: 'Try this fix 🔧.\n\n🔧 `read_file` [1] ⏳\n\nHere is the result.',
        ...(formatted && {
          format: 'org.matrix.custom.html',
          formatted_body:
            '<p>Try this fix 🔧.</p><p>🔧 <code>read_file</code> [1] ⏳</p><p>Here is the result.</p>',
        }),
      },
    })!;
    expect(() => buildForwardContent(source, { ...plain, toolRows: true })).toThrow(
      'unresolvedToolRows'
    );
  }
);

const cleanedBackendQuotes: Partial<Record<keyof typeof backendBodies, [string, string]>> = {
  'reply with one tool call': ['Let me check.\n\nIt is sunny.', 'Let me check. It is sunny.'],
  'grouped and pending tool calls': ['Let me check.\n\nIt is sunny.', 'Let me check. It is sunny.'],
  'leading and trailing tool calls': ['Answer', 'Answer'],
  'LaTeX around a tool call': [
    '$$\nE = mc^2\n$$\n\nInline $x^2$ stays.',
    '$$ E = mc^2 $$ Inline $x^2$ stays.',
  ],
  'indented code block containing a fence': [
    'Example:\n\n    ```\n    code\n\nAnswer',
    'Example: ``` code Answer',
  ],
  'fence closed by the end of its block quote': ['> ```\n> code\n\nAnswer', 'code Answer'],
  'fence closed by the end of its list item': ['- ```\n  code\n\nAnswer', 'code Answer'],
  'tool call after an escaped HTML comment opener': ['<!--\n\nAnswer', '<!-- Answer'],
  'CRLF line endings': ['A\n\nB', 'A B'],
  'unspaced consecutive tool calls': ['Answer', 'Answer'],
};

it.each(Object.entries(backendBodies))(
  'forwards tool-marker fixture safely: %s',
  (name, fixture) => {
    const source = get({
      content: { msgtype: 'm.text', format: 'org.matrix.custom.html', ...fixture },
    })!;
    const forward = () => buildForwardContent(source, { ...plain, toolRows: true });
    const expected = cleanedBackendQuotes[name as keyof typeof backendBodies];
    if (expected) {
      const [cleanedBody, visibleText] = expected;
      const content = forward();
      expect(content).toMatchObject({
        msgtype: 'm.text',
        body: quotedLines(cleanedBody),
        format: 'org.matrix.custom.html',
        ...noMentions,
      });
      const template = document.createElement('template');
      template.innerHTML = String(content.formatted_body);
      const quote = template.content.querySelector('blockquote');
      quote?.querySelectorAll('br').forEach((line) => line.replaceWith('\n'));
      expect(quote?.textContent?.replace(/\s+/g, ' ').trim()).toBe(visibleText);
      expect(content.formatted_body).not.toMatch(/🔧|⏳/u);
    } else {
      // Ambiguous fixtures include literal examples that would be corrupted by guessing.
      expect(forward).toThrow(
        name === 'tool calls only' ? 'noShareableText' : 'unresolvedToolRows'
      );
    }
  }
);

it.each([
  ['🔧 `read_file` [1]\n\nAnswer', '<p>Different text</p>'],
  ['Answer', '<p>🔧 <code>read_file</code> [1]</p><p>Answer</p>'],
  ['🔧 `read_file` [1]\n\nAnswer', '<p>🔧 <code>other</code> [1]</p><p>Answer</p>'],
  ['🔧 `read_file` [1]\n\nAnswer 🔧', '<p>🔧 <code>read_file</code> [1]</p><p>Answer</p>'],
])('blocks a forward when tool markers cannot be matched between body and HTML', (body, html) => {
  const source = get({
    content: { msgtype: 'm.text', body, format: 'org.matrix.custom.html', formatted_body: html },
  })!;
  expect(() => buildForwardContent(source, { ...plain, toolRows: true })).toThrow(
    'unresolvedToolRows'
  );
});

it('keeps ordinary formatted prose containing a wrench', () => {
  const body = 'Try this fix 🔧.';
  const formatted_body = '<p>Try this <b>fix</b> 🔧.</p>';
  const source = get({
    content: { msgtype: 'm.text', body, format: 'org.matrix.custom.html', formatted_body },
  })!;
  expect(buildForwardContent(source, { ...plain, toolRows: true })).toEqual({
    msgtype: 'm.text',
    body: `> ${body}`,
    format: 'org.matrix.custom.html',
    formatted_body: `<blockquote>${formatted_body}</blockquote>`,
    ...noMentions,
  });
});

it('treats a file sidecar as text and never forwards its JSON envelope or encrypted-source text', () => {
  const source = get({
    content: {
      msgtype: 'm.file',
      body: 'preview',
      url: 'mxc://example.org/sidecar',
      'io.mindroom.long_text': { version: 2 },
    },
  })!;
  expect(() => buildForwardContent(source, plain)).toThrow('longTextUnavailable');
  const hydrated = {
    body: 'whole message',
    format: 'org.matrix.custom.html',
    formatted_body: '<p><b>whole message</b></p>',
  };
  const sourceRef = { room_id: '!original:example.org', event_id: '$original' };
  expect(buildForwardContent(source, { ...plain, hydrated, sourceRef })).toEqual({
    msgtype: 'm.text',
    body: '> whole message',
    'io.mindroom.forward_source': sourceRef,
    ...noMentions,
  });
  expect(() =>
    buildForwardContent(source, { ...plain, hydrated: { body: '世'.repeat(14_000) } })
  ).toThrow('tooLarge');
  expect(() =>
    buildForwardContent(source, { sourceEncrypted: true, hydrated: { body: 'private' } })
  ).toThrow('encryptedText');
  for (const msgtype of ['m.text', 'm.notice', 'm.emote']) {
    const text = get({ content: { msgtype, body: 'private' } })!;
    expect(() => buildForwardContent(text, { sourceEncrypted: true })).toThrow('encryptedText');
  }
});

it('blocks a decrypted edit of a plaintext message from being forwarded as text', async () => {
  const { room } = makeUiRoom();
  const event = makeUiEvent({}, { content: { msgtype: 'm.text', body: 'Public original' } });
  const relation = { rel_type: 'm.replace', event_id: event.getId() };
  const edit = makeUiEvent(
    {},
    {
      event_id: '$edit',
      type: 'm.room.encrypted',
      origin_server_ts: event.getTs() + 1,
      content: { ciphertext: 'ciphertext', 'm.relates_to': relation },
    }
  );
  await edit.attemptDecryption({
    decryptEvent: async () => ({
      clearEvent: {
        type: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: '* Private edit',
          'm.new_content': { msgtype: 'm.text', body: 'Private edit' },
          'm.relates_to': relation,
        },
      },
    }),
  } as never);
  event.makeReplaced(edit);

  const source = getForwardSource(room, event)!;
  expect(source.content.body).toBe('Private edit');
  const sourceEncrypted = isEncryptedForwardSource(room, event, source);
  expect(sourceEncrypted).toBe(true);
  expect(() => buildForwardContent(source, { sourceEncrypted })).toThrow('encryptedText');
});

const encryptedLongTextSidecar = {
  file: { url: 'mxc://example.org/sidecar', v: 'v2' },
  'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
};

it.each([
  ['top-level', encryptedLongTextSidecar],
  ['nested', { 'm.new_content': encryptedLongTextSidecar }],
  [
    'nested with unsupported metadata',
    {
      'm.new_content': {
        ...encryptedLongTextSidecar,
        'io.mindroom.long_text': { version: 1 },
      },
    },
  ],
] as const)('blocks encrypted long-text sidecars in a plaintext room (%s)', (_, sidecar) => {
  const { room } = makeUiRoom();
  const event = makeUiEvent({}, { content: { msgtype: 'm.file', body: 'preview', ...sidecar } });
  const source = getForwardSource(room, event)!;
  expect(source).toMatchObject({ kind: 'text', longText: true });
  const sourceEncrypted = isEncryptedForwardSource(room, event, source);
  expect(sourceEncrypted).toBe(true);
  expect(() =>
    buildForwardContent(source, { sourceEncrypted, hydrated: { body: 'private' } })
  ).toThrow(new ForwardError('encryptedText'));
});

it('sets an MSC2530 caption while allowlisting media metadata and keeping the original name', () => {
  const source = get({
    content: {
      msgtype: 'm.image',
      body: 'picture.jpg',
      url: 'mxc://example.org/image',
      info: {
        w: 100,
        h: -1,
        duration: Infinity,
        size: 123,
        mimetype: 'image/jpeg',
        privateUrl: 'http://example.org',
        'xyz.amorgan.blurhash': 'LKO2?U',
      },
    },
  })!;
  const content = buildForwardContent(source, { ...plain, note: 'Look at this' });
  expect(content).toEqual({
    msgtype: 'm.image',
    body: 'Look at this',
    filename: 'picture.jpg',
    info: { w: 100, size: 123, mimetype: 'image/jpeg', 'xyz.amorgan.blurhash': 'LKO2?U' },
    ...noMentions,
  });
  expect(buildForwardContent(source, plain)).toMatchObject({ body: 'picture.jpg' });
  expect(buildForwardContent(source, plain)).not.toHaveProperty('filename');
});

it.each(['m.image', 'm.video'])('preserves a spoiler on %s', (msgtype) => {
  const source = get({
    content: { msgtype, body: 'spoiler', [MEDIA_SPOILER_PROPERTY]: true },
  })!;
  expect(buildForwardContent(source, plain)[MEDIA_SPOILER_PROPERTY]).toBe(true);
});

it.each([
  ['m.image', false],
  ['m.image', 'true'],
  ['m.video', false],
  ['m.video', 'true'],
  ['m.file', true],
  ['m.audio', true],
])('omits the spoiler flag on %s with value %j', (msgtype, flag) => {
  const source = get({
    content: { msgtype, body: 'attachment', [MEDIA_SPOILER_PROPERTY]: flag },
  })!;
  expect(buildForwardContent(source, plain)).not.toHaveProperty(MEDIA_SPOILER_PROPERTY);
});

it('keeps the original media caption below the forwarding note', () => {
  const source = get({
    content: { msgtype: 'm.image', filename: 'photo.jpg', body: 'Sunset' },
  })!;
  expect(buildForwardContent(source, { ...plain, note: 'Check this' })).toMatchObject({
    filename: 'photo.jpg',
    body: 'Check this\n\nSunset',
  });
});

const captionLink = '<p><a href="https://example.org/setup">Setup guide</a></p>';

it.each(['', 'See <this> & more'])(
  'preserves sanitized media caption links with note %j',
  (note) => {
    const source = get({
      content: {
        msgtype: 'm.image',
        filename: 'photo.jpg',
        body: 'Setup guide',
        format: 'org.matrix.custom.html',
        formatted_body:
          '<p><a href="https://example.org/setup" onclick="unsafe()">Setup guide</a></p><script>unsafe()</script>',
      },
    })!;
    expect(buildForwardContent(source, { ...plain, note })).toMatchObject({
      filename: 'photo.jpg',
      body: note ? `${note}\n\nSetup guide` : 'Setup guide',
      format: 'org.matrix.custom.html',
      formatted_body: note ? `<p>See &lt;this&gt; &amp; more</p>${captionLink}` : captionLink,
    });
  }
);

it.each([
  ['<plan>Private draft</plan>Setup guide', captionLink],
  ['Setup guide<plan>Private draft', captionLink],
  [
    '<plan>Private draft <analysis>private detail</plan>Setup guide',
    `<plan>Private draft <analysis>private detail</plan>${captionLink}`,
  ],
])('drops private media caption text from both representations: %s', (body, formatted_body) => {
  const source = get({
    content: {
      msgtype: 'm.file',
      filename: 'setup.pdf',
      body,
      format: 'org.matrix.custom.html',
      formatted_body,
    },
  })!;
  expect(buildForwardContent(source, plain)).toMatchObject({
    body: 'Setup guide',
    formatted_body: captionLink,
  });
});

it.each([{ filename: 'photo.jpg', body: 'photo.jpg' }, { body: 'photo.jpg' }])(
  'uses only the note as the caption for uncaptioned media (%j)',
  (original) => {
    const source = get({ content: { msgtype: 'm.image', ...original } })!;
    expect(buildForwardContent(source, { ...plain, note: 'Check this' })).toMatchObject({
      filename: 'photo.jpg',
      body: 'Check this',
    });
  }
);

it.each([
  { type: 'm.sticker' },
  { type: 'm.poll.start' },
  { type: 'm.room.encrypted' },
  { state_key: '' },
  { content: { msgtype: 'm.location', body: 'location' } },
  { event_id: '~pending' },
  { unsigned: { redacted_because: {} } },
])('does not offer Forward for %j', (fields) => {
  expect(get(fields)).toBeUndefined();
});

it('does not offer Forward for a local echo that has received an event ID but is still pending sync', () => {
  const { room } = makeUiRoom();
  const event = new MatrixEvent(makeUiEvent().event);
  event.setStatus(EventStatus.SENT);
  expect(getForwardSource(room, event)).toBeUndefined();
});
