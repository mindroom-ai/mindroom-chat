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
