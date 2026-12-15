import { expect, it } from 'vitest';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { deliveredRow } from './confirmedTranscript';

const roomId = '!sample:example.org';
const matrix = (...events: MatrixEvent[]) =>
  ({
    getRoom: (id: string) =>
      id === roomId
        ? {
            roomId,
            myUserId: '@me:example.org',
            currentState: { getStateEvents: () => null },
            getMyMembership: () => 'join',
            getLiveTimeline: () => ({ getEvents: () => events }),
          }
        : undefined,
  }) as unknown as MatrixClient;

function receipt({
  sender = '@mindroom_bot:example.org',
  call = 'recording',
  linked = true,
  external = true,
} = {}) {
  return new MatrixEvent({
    event_id: '$edit',
    type: 'm.room.message',
    sender,
    room_id: roomId,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$row' },
      'm.new_content': {
        'io.mindroom.call': {
          call_id: call,
          ...(external && { source: 'external' }),
          ended_at: '2026-10-01T12:00:00Z',
          ...(linked && { transcript_event_id: '$transcript' }),
        },
      },
    },
  });
}

it('only accepts delivery evidence from the matching external call and trusted room poster', () => {
  expect(
    deliveredRow(matrix(receipt({ linked: false })), roomId, 'recording', '$row')
  ).toBeUndefined();
  expect(
    deliveredRow(matrix(receipt({ external: false })), roomId, 'recording', '$row')
  ).toBeUndefined();
  expect(
    deliveredRow(matrix(receipt({ sender: '@guest:example.org' })), roomId, 'recording', '$row')
  ).toBeUndefined();
  expect(
    deliveredRow(matrix(receipt({ call: 'another-call' })), roomId, 'recording', null)
  ).toBeUndefined();
  expect(deliveredRow(matrix(receipt()), roomId, 'recording', '$another-row')).toBeUndefined();
  expect(
    deliveredRow(matrix(receipt()), '!another:example.org', 'recording', '$row')
  ).toBeUndefined();
  expect(deliveredRow(matrix(receipt()), roomId, 'recording', '$row')).toBe('$row');
  expect(deliveredRow(matrix(receipt()), roomId, 'recording', null)).toBe('$row');
});
