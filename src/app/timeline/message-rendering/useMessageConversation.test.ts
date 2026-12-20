import { MatrixEvent } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { indexMessageConversations } from './useMessageConversation';

const message = (id: string, rel_type?: string, event_id = '$root', type = 'm.room.message') =>
  new MatrixEvent({
    event_id: id,
    type,
    content: {
      msgtype: 'm.text',
      body: 'Example',
      ...(rel_type && { 'm.relates_to': { rel_type, event_id } }),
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
