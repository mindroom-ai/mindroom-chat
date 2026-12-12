import { EventStatus, MatrixEvent } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { getRootSubmissionGroup, planSubmissions } from './submissionGroups';
import { getFoldedThreadReplyCount } from './submissionCounts';

const rootRelation = { rel_type: 'm.thread', event_id: '$root', is_falling_back: true };

const member = (
  id: string,
  msgtype: string,
  relation?: object,
  options: { sender?: string; room?: string; type?: string; longText?: boolean } = {}
) =>
  new MatrixEvent({
    event_id: id,
    room_id: options.room ?? '!room:test',
    sender: options.sender ?? '@sender:test',
    type: options.type ?? 'm.room.message',
    content: {
      msgtype,
      [SUBMISSION_CONTENT_KEY]: { id: 'submit', more: false },
      'm.relates_to': relation,
      ...(options.longText ? { 'io.mindroom.long_text': { version: 2 } } : {}),
    },
  });

it('bridges a room upload and its thread children, leaving failed files standalone and ignoring closing markers', () => {
  const root = member('$root', 'm.image');
  const failedFile = member('~file', 'm.audio', rootRelation);
  failedFile.setStatus(EventStatus.NOT_SENT);
  const caption = member('$caption', 'm.file', rootRelation, { longText: true });
  const extraText = member('$more', 'm.notice', rootRelation);
  expect(planSubmissions([root, failedFile, caption, extraText])).toEqual([
    {
      anchor: root,
      caption,
      attachments: [root],
      members: [root, caption],
    },
  ]);
});

it('uses the wire thread and quote context of decrypted events', async () => {
  const encrypted = async (id: string, msgtype: string, relation: object) => {
    const event = new MatrixEvent({
      ...member(id, msgtype).event,
      type: 'm.room.encrypted',
      content: { algorithm: 'm.megolm.v1.aes-sha2', 'm.relates_to': relation },
    });
    await event.attemptDecryption({
      decryptEvent: async () => ({
        clearEvent: {
          type: 'm.room.message',
          content: { msgtype, [SUBMISSION_CONTENT_KEY]: { id: 'submit', more: false } },
        },
      }),
    } as never);
    return event;
  };
  const root = member('$root', 'm.image');
  const caption = await encrypted('$caption', 'm.text', rootRelation);
  const quotedFile = await encrypted('$quoted', 'm.file', {
    ...rootRelation,
    is_falling_back: false,
    'm.in_reply_to': { event_id: '$other-message' },
  });
  expect(caption.getOriginalContent()['m.relates_to']).toBeUndefined();
  expect(getRootSubmissionGroup(root, [caption, quotedFile])?.members).toEqual([root, caption]);
  expect(getFoldedThreadReplyCount(root, { length: 2, events: [caption, quotedFile] })).toBe(1);
});

it('joins a room caption sent before a retried upload root only in its own quote context', () => {
  const quote = { 'm.in_reply_to': { event_id: '$original-message' } };
  const caption = member('$caption', 'm.text', quote);
  const root = member('$root', 'm.image', quote);
  expect(planSubmissions([caption, root])).toEqual([
    { anchor: root, caption, members: [caption, root], attachments: [root] },
  ]);
  const file = member('$file', 'm.file', rootRelation);
  expect(planSubmissions([caption, root, file])).toEqual([
    { anchor: root, caption, members: [caption, root, file], attachments: [root, file] },
  ]);
  expect(planSubmissions([member('$other', 'm.text'), root, file])[0]?.caption).toBeUndefined();
  expect(
    planSubmissions([caption, root, file], (event) => event === caption)[0]?.caption
  ).toBeUndefined();
});

it('isolates different senders, rooms, fork segments and genuine replies', () => {
  const root = member('$root', 'm.image');
  const caption = member('$caption', 'm.text');
  const others = [
    member('$sender', 'm.file', undefined, { sender: '@other:test' }),
    member('$room', 'm.video', undefined, { room: '!other:test' }),
    member('$fork', 'm.file'),
    member('$quote', 'm.file', { 'm.in_reply_to': { event_id: '$root' } }),
    member('$reply', 'm.text', {
      ...rootRelation,
      is_falling_back: false,
      'm.in_reply_to': { event_id: '$root' },
    }),
    member('$otherthread', 'm.image', { ...rootRelation, event_id: '$other' }),
  ];
  expect(
    planSubmissions([root, ...others, caption], (event) => event.getId() === '$fork')[0]?.members
  ).toEqual([root, caption]);
  expect(
    planSubmissions([root, ...others, caption], (event) => event.getId() === '$fork')
  ).toHaveLength(1);
});

it('folds like-context media and does not fold unsupported or undecrypted events', () => {
  const quote = {
    ...rootRelation,
    'm.in_reply_to': { event_id: '$message' },
    is_falling_back: false,
  };
  const file = member('$file', 'm.image', quote);
  const video = member('$video', 'm.video', quote);
  const malformed = member('$bad', 'm.bad.encrypted', quote);
  const encrypted = member('$encrypted', 'm.file', quote, { type: 'm.room.encrypted' });
  const redacted = member('$redacted', 'm.file', quote);
  redacted.makeRedacted(
    new MatrixEvent({ type: 'm.room.redaction', redacts: '$redacted' }),
    {} as never
  );
  expect(planSubmissions([file, malformed, encrypted, redacted, video])[0]?.attachments).toEqual([
    file,
    video,
  ]);
});
