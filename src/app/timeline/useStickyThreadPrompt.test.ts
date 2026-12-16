import { EventType, MatrixEvent, type Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { indexStickyPrompts, stickyPromptBody } from './useStickyThreadPrompt';

const VIEWER = '@sam:example.org';
const AGENT = '@mindroom_ops:example.org';
const OTHER = '@pat:example.org';
const ROOM = '!room:example.org';
trustAgentsOfViewer(VIEWER);

const message = (id: string, sender = AGENT, content: Record<string, unknown> = {}) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM,
    sender,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: id, ...content },
  });

it('does not pair past a different human, a removed prompt, or a wake, even if hidden', () => {
  const removed = message('$removed', VIEWER);
  removed.setUnsigned({ redacted_because: { type: 'm.room.redaction' } } as never);
  const pairs = indexStickyPrompts({
    room: { roomId: ROOM } as Room,
    viewerId: VIEWER,
    events: [
      message('$first', VIEWER),
      message('$answer1'),
      message('$other', OTHER),
      message('$other-answer'),
      message('$second', VIEWER),
      message('$folded'),
      message('$answer2'),
      message('$wake', AGENT, { 'com.mindroom.source_kind': 'scheduled' }),
      message('$wake-answer'),
      message('$third', VIEWER),
      message('$silent-wake-answer'),
      message('$fourth', VIEWER),
      removed,
      message('$removed-answer'),
      message('$hidden-prompt', VIEWER),
      message('$hidden-answer'),
      message('$fifth', VIEWER),
      message('$impostor', '@mindroom_ops:elsewhere.org'),
      message('$no-pair'),
      message('$sixth', VIEWER),
      new MatrixEvent({
        event_id: '$encrypted',
        type: EventType.RoomMessageEncrypted,
        sender: OTHER,
      }),
      message('$after-encrypted'),
    ],
    getContent: (event) =>
      event.getId() === '$second'
        ? { msgtype: 'm.text', body: 'Edited question' }
        : event.getContent(),
    isQuietMarker: () => false,
    isHidden: (event) =>
      ['$wake', '$other', '$folded', '$hidden-prompt'].includes(event.getId() ?? ''),
    wakeBreaksBefore: () => new Set(['$silent-wake-answer']),
  });
  expect([...pairs]).toEqual([
    ['$answer1', { id: '$first', index: 0, text: '$first' }],
    ['$answer2', { id: '$second', index: 4, text: 'Edited question' }],
  ]);
});

it('uses genuine reply targets and never guesses when the target is ineligible', () => {
  const reply = (id: string, target: string, fallback = false) =>
    message(id, AGENT, {
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: '$first',
        is_falling_back: fallback,
        'm.in_reply_to': { event_id: target },
      },
    });
  const removed = message('$removed', VIEWER);
  removed.setUnsigned({ redacted_because: { type: 'm.room.redaction' } } as never);
  const pairs = indexStickyPrompts({
    room: { roomId: ROOM } as Room,
    viewerId: VIEWER,
    events: [
      message('$first', VIEWER),
      message('$other', OTHER),
      message('$hidden', VIEWER),
      removed,
      message('$second', VIEWER),
      reply('$explicit', '$first'),
      reply('$fallback', '$first', true),
      reply('$to-other', '$other'),
      reply('$to-hidden', '$hidden'),
      reply('$to-removed', '$removed'),
      reply('$to-missing', '$not-loaded'),
    ],
    getContent: (event) => event.getContent(),
    isQuietMarker: () => false,
    isHidden: (event) => event.getId() === '$hidden',
    wakeBreaksBefore: () => undefined,
  });
  expect([...pairs]).toEqual([
    ['$explicit', { id: '$first', index: 0, text: '$first' }],
    ['$fallback', { id: '$second', index: 4, text: '$second' }],
  ]);
});

it('does not pair a root prompt across a history gap but pairs prompts in the loaded tail', () => {
  const rows = {
    room: { roomId: ROOM } as Room,
    viewerId: VIEWER,
    events: [
      message('$root', VIEWER),
      message('$older-tail-answer'),
      message('$tail-prompt', VIEWER),
      message('$tail-answer'),
    ],
    getContent: (event: MatrixEvent) => event.getContent(),
    isQuietMarker: () => false,
    isHidden: () => false,
    wakeBreaksBefore: () => undefined,
  };
  const partial = indexStickyPrompts({ ...rows, threadLoadOlderAt: 0 });
  expect([...partial]).toEqual([
    ['$tail-answer', { id: '$tail-prompt', index: 2, text: '$tail-prompt' }],
  ]);
  expect(indexStickyPrompts(rows).get('$older-tail-answer')?.id).toBe('$root');
});

it('reads the prompt rather than the Matrix reply fallback', () => {
  expect(
    stickyPromptBody({
      msgtype: 'm.text',
      body: '> <@pat:example.org> Quoted\r\n> quote\r\n\r\nActual prompt',
    })
  ).toBe('Actual prompt');
  expect(
    stickyPromptBody({ msgtype: 'm.text', body: '> <@pat:example.org> Truncated fallback' })
  ).toBeUndefined();
  expect(
    stickyPromptBody({ msgtype: 'm.text', body: '> <@pat:example.org Broken fallback\n\nText' })
  ).toBeUndefined();
});

it('reads the prose after a Markdown quote but does not preview the quote itself', () => {
  expect(
    stickyPromptBody({ msgtype: 'm.text', body: '> The nightly export failed\n\nWhat changed?' })
  ).toBe('What changed?');
  expect(
    stickyPromptBody({ msgtype: 'm.text', body: '> The nightly export failed\n\n' })
  ).toBeUndefined();
  expect(
    stickyPromptBody({ msgtype: 'm.text', body: '> The nightly export failed\nStill quoted' })
  ).toBeUndefined();
});

it.each([
  { body: 'Hide ||secret||' },
  { body: '> Reference\n\nHide ||secret||' },
  { body: 'Plaintext secret', formatted_body: '<span DATA-MX-SPOILER="reason">secret</span>' },
  { body: 'Plaintext secret', formatted_body: '<DETAILS class="note">secret</DETAILS>' },
  { body: 'Question\n\n<details><summary>More</summary>secret</details>' },
  { body: 'Question\n\n<Details\nclass="note">secret</Details>' },
  { body: 'A filename', msgtype: 'm.image' },
])('does not expose spoilers, disclosures, or attachment bodies: %j', (content) => {
  expect(stickyPromptBody({ msgtype: 'm.text', ...content })).toBeUndefined();
});
