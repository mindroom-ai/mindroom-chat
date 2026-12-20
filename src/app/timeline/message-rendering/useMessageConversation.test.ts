import { MatrixEvent } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { indexMessageConversations } from './useMessageConversation';

const message = (
  id: string,
  rel_type?: string,
  event_id = '$root',
  type = 'm.room.message',
  content: Record<string, unknown> = {}
) =>
  new MatrixEvent({
    event_id: id,
    type,
    sender: '@reader:example.org',
    content: {
      msgtype: 'm.text',
      body: 'Example',
      ...(rel_type && { 'm.relates_to': { rel_type, event_id } }),
      ...content,
    },
  });

it('advances only for a later real message in the same loaded conversation', () => {
  const root = message('$root');
  const answer = message('$answer', 'm.thread');
  const noise = [
    message('$edited', 'm.replace', '$answer'),
    message('$reaction', 'm.annotation', '$answer', 'm.reaction'),
    message('$elsewhere', 'm.thread', '$other'),
    message('$room'),
    message('~pending', 'm.thread'),
  ];
  const rows = [message('$older', 'm.thread'), root, answer, ...noise];
  expect(indexMessageConversations(rows)(answer, '$answer')).toEqual({
    threadId: '$root',
    latestEventId: '$answer',
    isLatestInConversation: true,
  });
  const continued = message('$continued', 'm.thread');
  const lookup = indexMessageConversations([...rows, continued]);
  expect(lookup(answer, '$answer')).toEqual({
    threadId: '$root',
    latestEventId: '$continued',
    isLatestInConversation: false,
  });
  expect(lookup(root, '$root').threadId).toBe('$root');
  expect(lookup(continued, '$continued').isLatestInConversation).toBe(true);
});

it('counts a finished streaming answer at its original position and ID', () => {
  const root = message('$root');
  const answer = message('$answer', 'm.thread', '$root', 'm.room.message', { msgtype: 'm.notice' });
  const waiting = message('$waiting', 'm.thread', '$root', 'm.room.message', {
    msgtype: 'm.notice',
  });
  const edit = message('$edit', 'm.replace', '$answer', 'm.room.message', {
    'm.new_content': { msgtype: 'm.text', body: 'Finished' },
  });
  const rows = [root, answer, waiting, edit];
  expect(indexMessageConversations(rows)(answer, '$answer').latestEventId).toBe('$root');
  answer.makeReplaced(edit);
  expect(indexMessageConversations(rows)(answer, '$answer')).toEqual({
    threadId: '$root',
    latestEventId: '$answer',
    isLatestInConversation: true,
  });
  const reply = message('$reply', 'm.thread');
  expect(
    indexMessageConversations([root, answer, waiting, reply, edit])(answer, '$answer').latestEventId
  ).toBe('$reply');
});

it.each(['m.poll.start', 'org.matrix.msc3381.poll.start'])(
  'counts a subsequent %s poll in the same conversation',
  (pollType) => {
    const root = message('$root');
    const answer = message('$answer', 'm.thread');
    const poll = message('$poll', 'm.thread', '$root', pollType, { msgtype: undefined });
    expect(indexMessageConversations([root, answer, poll])(answer, '$answer')).toEqual({
      threadId: '$root',
      latestEventId: '$poll',
      isLatestInConversation: false,
    });
  }
);
