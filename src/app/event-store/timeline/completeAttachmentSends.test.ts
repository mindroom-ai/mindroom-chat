import { createClient, EventStatus, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { planCompleteAttachmentSends } from './completeAttachmentSends';

const thread = (id: string) => ({
  rel_type: 'm.thread',
  event_id: id,
  is_falling_back: true,
  'm.in_reply_to': { event_id: id },
});
const part = (index: number, options: Partial<IEvent> = {}, content = options.content, total = 3) =>
  new MatrixEvent({
    event_id: `$part${index}`,
    type: 'm.room.message',
    room_id: '!room:example.org',
    sender: '@author:example.org',
    ...options,
    content: {
      ...(index === 2
        ? { msgtype: 'm.text', body: 'See these' }
        : { msgtype: 'm.file', body: `file${index}.txt`, url: `mxc://example.org/file${index}` }),
      [SUBMISSION_CONTENT_KEY]: {
        id: 'submission',
        more: index !== 2,
        version: 2,
        index,
        total,
        role: index === 2 ? 'caption' : 'attachment',
      },
      ...content,
    },
  });

const inThread = (index: number, id: string) =>
  part(index, { content: { 'm.relates_to': thread(id) } });

describe('planCompleteAttachmentSends', () => {
  it('uses slot order, accepting the actual upload root and only its matching children', () => {
    const root = part(0);
    const second = inThread(1, '$part0');
    const caption = inThread(2, '$part0');
    expect(planCompleteAttachmentSends([caption, second, root, inThread(1, '$part0')])).toEqual([
      { anchor: root, caption, members: [root, second, caption] },
    ]);
    expect(planCompleteAttachmentSends([root, caption])).toEqual([]);
    expect(planCompleteAttachmentSends([root, second, part(2)])).toEqual([]);
    expect(planCompleteAttachmentSends([root, second, inThread(2, '$elsewhere')])).toEqual([]);
  });

  it('accepts Classic peers and existing-thread peers but not different reply scopes', () => {
    expect(planCompleteAttachmentSends([part(0), part(2), part(1)])).toHaveLength(1);
    expect(
      planCompleteAttachmentSends([0, 1, 2].map((i) => inThread(i, '$existing')))
    ).toHaveLength(1);
    const reply = { 'm.in_reply_to': { event_id: '$target' } };
    const [first, second, caption] = [0, 1, 2].map((i) =>
      part(i, { content: { 'm.relates_to': reply } })
    );
    expect(planCompleteAttachmentSends([first!, second!, caption!])).toHaveLength(1);
    expect(planCompleteAttachmentSends([first!, second!, part(2)])).toEqual([]);
  });

  it('accepts media-only and long-text captions', () => {
    const first = part(0, {}, {}, 2);
    const second = part(1, {}, {}, 2);
    expect(planCompleteAttachmentSends([second, first])[0]).toEqual({
      anchor: first,
      caption: undefined,
      members: [first, second],
    });
    const caption = part(2, {
      content: {
        msgtype: 'm.file',
        url: 'mxc://example.org/sidecar',
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      },
    });
    expect(planCompleteAttachmentSends([part(0), part(1), caption])[0]?.caption).toBe(caption);
  });

  it('uses original markers and still shows a replaced caption', () => {
    const caption = part(2);
    caption.makeReplaced(
      new MatrixEvent({
        event_id: '$edit',
        sender: caption.getSender(),
        type: 'm.room.message',
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: caption.getId() },
          'm.new_content': { msgtype: 'm.text', body: 'Revised' },
        },
      })
    );
    expect(caption.getContent().body).toBe('Revised');
    expect(planCompleteAttachmentSends([part(0), part(1), caption])[0]?.caption).toBe(caption);
    const unmarked = part(2, { content: { [SUBMISSION_CONTENT_KEY]: undefined } });
    unmarked.makeReplaced(
      new MatrixEvent({ content: { 'm.new_content': caption.getOriginalContent() } })
    );
    expect(planCompleteAttachmentSends([part(0), part(1), unmarked])).toEqual([]);
  });

  it('waits for a decrypted original marker, using its wire thread relation', async () => {
    const first = part(0);
    const second = inThread(1, '$part0');
    const clear = part(2);
    const caption = new MatrixEvent({
      ...clear.event,
      type: 'm.room.encrypted',
      content: {
        algorithm: 'm.megolm.v1.aes-sha2',
        ciphertext: 'opaque',
        'm.relates_to': thread('$part0'),
      },
    });
    expect(planCompleteAttachmentSends([first, second, caption])).toEqual([]);
    await caption.attemptDecryption({
      decryptEvent: async () => ({
        clearEvent: { type: 'm.room.message', content: clear.getContent() },
      }),
    } as never);
    expect(planCompleteAttachmentSends([first, second, caption])[0]?.caption).toBe(caption);
  });

  it.each([
    undefined,
    { id: 'submission', more: true },
    { version: 2, id: 'submission', index: 1, total: 1, role: 'attachment', more: true },
    { version: 2, id: 'submission', index: 1, total: 2 ** 40, role: 'attachment', more: true },
    { version: 2, id: 'submission', index: 1.5, total: 3, role: 'attachment', more: true },
    { version: 2, id: 'submission', index: 1, total: 3, role: 'caption', more: true },
    { version: 2, id: 'submission', index: 1, total: 3, role: 'attachment' },
  ])('falls back for invalid or old markers (%j)', (marker) => {
    expect(
      planCompleteAttachmentSends([
        part(0),
        part(1, { content: { [SUBMISSION_CONTENT_KEY]: marker } }),
        part(2),
      ])
    ).toEqual([]);
  });

  it.each([
    { sender: '@different:example.org' },
    { room_id: '!different:example.org' },
    { event_id: '~local' },
    { event_id: '$part0' },
    { state_key: '' },
    { type: 'm.room.encrypted' },
    { content: { msgtype: 'm.location' } },
    { content: { url: undefined } },
  ])('does not bridge invalid or unavailable members (%j)', (options) => {
    expect(planCompleteAttachmentSends([part(0), part(1, options), part(2)])).toEqual([]);
  });

  it('does not hide duplicate slots, failed events or removals', () => {
    const first = part(0);
    const second = part(1);
    const caption = part(2);
    expect(
      planCompleteAttachmentSends([first, second, part(1, { event_id: '$dup' }), caption])
    ).toEqual([]);
    second.setStatus(EventStatus.NOT_SENT);
    expect(planCompleteAttachmentSends([first, second, caption])).toEqual([]);
    second.setStatus(null);
    expect(planCompleteAttachmentSends([first, second, caption])).toHaveLength(1);
    expect(
      planCompleteAttachmentSends([first, second, caption], { isAvailable: (e) => e !== second })
    ).toEqual([]);
    const client = createClient({ baseUrl: 'https://example.org', userId: '@author:example.org' });
    const room = new Room('!room:example.org', client, '@author:example.org');
    second.makeRedacted(new MatrixEvent({ type: 'm.room.redaction' }), room);
    expect(planCompleteAttachmentSends([first, second, caption])).toEqual([]);
  });
});

const KEY = 'org.example.source_id';
const SECOND = 'org.example.other_id';
const related = (
  id: string,
  text = false,
  options: Partial<IEvent> = {},
  extra = options.content
) =>
  new MatrixEvent({
    event_id: id,
    type: 'm.room.message',
    room_id: '!room:example.org',
    sender: '@author:example.org',
    origin_server_ts: 1234,
    ...options,
    content: {
      msgtype: text ? 'm.text' : 'm.file',
      body: id,
      ...(text ? {} : { url: 'mxc://example.org/file' }),
      [KEY]: 'message',
      ...extra,
    },
  });
const plan = (...events: MatrixEvent[]) =>
  planCompleteAttachmentSends(events, { relatedContentKeys: [KEY, SECOND] });

describe('external attachment identity', () => {
  it('requires opt-in and keeps the anchor first, then the files in input order', () => {
    const anchor = related('$text', true);
    const early = related('$early');
    const late = related('$late');
    const events = [early, related('$unrelated', true, { origin_server_ts: 2000 }), anchor, late];
    expect(planCompleteAttachmentSends(events)).toEqual([]);
    expect(plan(...events)).toEqual([{ anchor, caption: anchor, members: [anchor, early, late] }]);
    expect(plan(...events, related('$ambiguous', true, { content: { body: null } }))).toEqual([]);
  });

  it.each([
    { origin_server_ts: undefined },
    { origin_server_ts: 0 },
    { origin_server_ts: 1234.5 },
    { origin_server_ts: Number.MAX_SAFE_INTEGER + 1 },
    { origin_server_ts: 1235 },
    { room_id: '!other:example.org' },
    { sender: '@other:example.org' },
    { event_id: '~local' },
    { state_key: '' },
    { type: 'm.room.encrypted' },
    { content: { [KEY]: '' } },
    { content: { [KEY]: ' ' } },
    { content: { [KEY]: 12 } },
    { content: { [KEY]: ' message' } },
    { content: { [KEY]: undefined, [SECOND]: 'message' } },
    { content: { 'm.relates_to': thread('$file') } },
    { content: { 'm.relates_to': { rel_type: 'm.replace', event_id: '$text' } } },
    { content: { msgtype: 'm.location' } },
    { content: { url: 'https://example.org/file' } },
  ])('omits an ineligible sibling (%j) without poisoning eligible ones', (options) => {
    const anchor = related('$text', true);
    const file = related('$valid');
    expect(plan(anchor, related('$file', false, options), file)[0]?.members).toEqual([
      anchor,
      file,
    ]);
  });

  it('uses the first valid own key without borrowing identity from a prototype', () => {
    const anchor = related('$text', true, { content: { [KEY]: ' ', [SECOND]: 'message' } });
    const file = related('$file', false, { content: { [SECOND]: 'message' } });
    expect(plan(anchor, file)).toEqual([]);
    delete file.event.content?.[KEY];
    Object.setPrototypeOf(file.event.content!, { [KEY]: 'ignored' });
    expect(plan(anchor, file)[0]?.members).toEqual([anchor, file]);
  });

  it('joins matching genuine quotes and unquoted peers but never other threads or a quoted file', () => {
    const scoped = (id: string, text: boolean, reply?: string, root = '$root') =>
      related(id, text, {
        content: {
          'm.relates_to': {
            ...thread(root),
            is_falling_back: !reply,
            'm.in_reply_to': { event_id: reply ?? '$previous' },
          },
        },
      });
    const anchor = scoped('$text', true, '$quoted');
    const match = scoped('$match', false, '$quoted');
    const fallback = scoped('$fallback', false);
    expect(
      plan(
        anchor,
        match,
        fallback,
        scoped('$quoted', false),
        scoped('$wrong', false, '$other'),
        scoped('$outside', false, undefined, '$other'),
        related('$room')
      )[0]?.members
    ).toEqual([anchor, match, fallback]);
  });

  it('never falls back from a native marker, even if it is malformed, legacy or incomplete', () => {
    const anchor = related('$text', true);
    for (const marker of [
      undefined,
      { id: 'legacy', more: true },
      part(0).getContent()[SUBMISSION_CONTENT_KEY],
    ]) {
      expect(
        plan(anchor, related('$file', false, { content: { [SUBMISSION_CONTENT_KEY]: marker } }))
      ).toEqual([]);
    }
    const native = [0, 1, 2].map((i) =>
      part(i, { origin_server_ts: 1234, content: { [KEY]: 'message' } })
    );
    expect(plan(anchor, ...native)).toEqual([
      { anchor: native[0], caption: native[2], members: native },
    ]);
    expect(plan(anchor, related('$part1'), ...native)[0]?.members).toEqual(native);
  });

  it('deduplicates SDK copies and discards redacted or conflicting IDs', () => {
    const anchor = related('$text', true);
    const file = related('$file');
    const good = related('$good');
    expect(plan(file, anchor, related('$text', true), related('$file'))[0]?.members).toEqual([
      anchor,
      file,
    ]);
    expect(plan(file, anchor, related('$file', true), good)).toEqual([]);
    expect(
      plan(
        file,
        anchor,
        related('$file', false, { content: { 'm.relates_to': thread('$thread') } }),
        good
      )[0]?.members
    ).toEqual([anchor, good]);
    const redacted = related('$file');
    const client = createClient({ baseUrl: 'https://example.org', userId: '@author:example.org' });
    redacted.makeRedacted(
      new MatrixEvent({ type: 'm.room.redaction' }),
      new Room('!room:example.org', client, '@author:example.org')
    );
    expect(plan(file, anchor, redacted, good)[0]?.members).toEqual([anchor, good]);
  });

  it('uses latest edits for eligibility without letting an edit create membership', () => {
    const anchor = related('$text', true);
    const file = related('$file');
    let revision = 0;
    const edit = (event: MatrixEvent, content: Record<string, unknown>) =>
      event.makeReplaced(
        new MatrixEvent({
          event_id: `$edit${revision++}`,
          sender: event.getSender(),
          content: { 'm.new_content': content },
        })
      );
    edit(anchor, { msgtype: 'm.text', body: 'Changed' });
    expect(plan(anchor, file)).toHaveLength(1);
    edit(anchor, {
      msgtype: 'm.file',
      body: 'Long text',
      url: 'mxc://example.org/text',
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    });
    expect(plan(anchor, file)).toHaveLength(1);
    edit(anchor, { msgtype: 'm.notice', body: 'Role changed' });
    expect(plan(anchor, file)).toEqual([]);
    edit(anchor, { msgtype: 'm.text', body: 'Changed again' });
    edit(file, { msgtype: 'm.text', body: 'Not a file now' });
    expect(plan(anchor, file)).toEqual([]);
    const unmarked = related('$unmarked', false, { content: { [KEY]: undefined } });
    edit(unmarked, related('$copy').getContent());
    expect(plan(anchor, unmarked)).toEqual([]);
    expect(plan(anchor, related('$file'), file)).toEqual([]);
    const pending = related('$pending');
    pending.setStatus(EventStatus.NOT_SENT);
    expect(plan(pending, anchor)).toEqual([]);
    expect(
      planCompleteAttachmentSends([anchor, related('$good')], {
        relatedContentKeys: [KEY],
        isAvailable: (event) => event !== anchor,
      })
    ).toEqual([]);
  });

  it('waits for the original identity of encrypted thread siblings to decrypt', async () => {
    const anchor = related('$text', true, { content: { 'm.relates_to': thread('$root') } });
    const clear = related('$file');
    const encrypted = new MatrixEvent({
      ...clear.event,
      type: 'm.room.encrypted',
      content: { algorithm: 'm.megolm.v1.aes-sha2', 'm.relates_to': thread('$root') },
    });
    expect(plan(anchor, encrypted)).toEqual([]);
    await encrypted.attemptDecryption({
      decryptEvent: async () => ({
        clearEvent: { type: 'm.room.message', content: clear.getContent() },
      }),
    } as never);
    expect(plan(anchor, encrypted)[0]?.members).toEqual([anchor, encrypted]);
  });
});
