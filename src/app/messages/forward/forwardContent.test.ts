import { EventStatus, MatrixEvent } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { makeUiEvent, makeUiRoom } from '../../ui-actions/testUtils';
import { buildForwardContent, getForwardSource } from './forwardContent';

const plain = { sourceEncrypted: false };
const get = (fields: Record<string, unknown>) =>
  getForwardSource(makeUiRoom().room, makeUiEvent({}, fields));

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
    formatted_body: '<p>a &lt; b &amp; c</p><hr><p><b>Edited</b></p>',
    'm.mentions': {},
  });
  expect(latest['m.mentions']).toEqual({ room: true });
});

const threadRelation = {
  rel_type: 'm.thread',
  event_id: '$root',
  is_falling_back: true,
  'm.in_reply_to': { event_id: '$root' },
};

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
    body: 'My reply',
    'm.mentions': {},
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
    body,
    ...formatting,
    'm.mentions': {},
  });
});

it('strips a senderless reply fallback when the HTML has a matching mx-reply block', () => {
  const source = get({
    content: {
      msgtype: 'm.text',
      body: '> Private fallback\r\n> Second line\r\n\r\nI agree',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<mx-reply><blockquote>Private fallback</blockquote></mx-reply><p>I agree</p>',
      'm.relates_to': threadRelation,
    },
  })!;
  expect(buildForwardContent(source, plain)).toEqual({
    msgtype: 'm.text',
    body: 'I agree',
    format: 'org.matrix.custom.html',
    formatted_body: '<p>I agree</p>',
    'm.mentions': {},
  });
});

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
    body: 'Here is the result.',
    'm.mentions': {},
  });
});

it.each([false, true])(
  'strips tool rows but keeps wrench emoji in prose (formatted: %s)',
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
    expect(buildForwardContent(source, { ...plain, toolRows: true })).toEqual({
      msgtype: 'm.text',
      body: 'Try this fix 🔧.\n\nHere is the result.',
      'm.mentions': {},
    });
  }
);

it.each([
  ['🔧 `read_file` [1]\n\nAnswer', '<p>Different text</p>'],
  ['Answer', '<p>🔧 <code>read_file</code> [1]</p><p>Answer</p>'],
  ['🔧 `read_file` [1]\n\nAnswer', '<p>🔧 <code>other</code> [1]</p><p>Answer</p>'],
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
    body,
    format: 'org.matrix.custom.html',
    formatted_body,
    'm.mentions': {},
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
  expect(buildForwardContent(source, { ...plain, hydrated: { body: 'whole message' } })).toEqual({
    msgtype: 'm.text',
    body: 'whole message',
    'm.mentions': {},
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
    'm.mentions': {},
  });
  expect(buildForwardContent(source, plain)).toMatchObject({ body: 'picture.jpg' });
  expect(buildForwardContent(source, plain)).not.toHaveProperty('filename');
});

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
