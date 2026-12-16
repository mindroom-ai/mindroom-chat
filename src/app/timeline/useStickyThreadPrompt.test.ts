import { createClient, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import {
  createPasteMarker,
  formatPasteMarkerTextAsHtml,
} from '../matrix/protocol/pasteAttachmentMarker';
import { SUBMISSION_CONTENT_KEY } from '../matrix/protocol/submission';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { MEDIA_SPOILER_PROPERTY } from '../matrix/send/msgContent';
import { buildCanvasResponseContent } from '../messages/canvas/canvasMessages';
import { planVoiceTranscripts } from '../messages/voiceTranscripts';
import { attachmentSendRows } from './attachmentSendRows';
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

it('pairs the current live notice and finished answer, but not ordinary or hidden notices', () => {
  const liveNotice = { msgtype: 'm.notice', 'io.mindroom.stream_status': 'streaming' };
  const pairs = indexStickyPrompts({
    room: { roomId: ROOM } as Room,
    viewerId: VIEWER,
    events: [
      message('$question', VIEWER),
      message('$notice', AGENT, { msgtype: 'm.notice' }),
      message('$hidden', AGENT, liveNotice),
      message('$quiet', AGENT, liveNotice),
      message('$live', AGENT, { msgtype: 'm.notice' }),
      message('$finished', AGENT, liveNotice),
      message('$spoof', '@mindroom_ops:elsewhere.org', liveNotice),
    ],
    getContent: (event) => {
      switch (event.getId()) {
        case '$live':
          return { ...event.getContent(), ...liveNotice };
        case '$finished':
          return { msgtype: 'm.text', body: 'Done', 'io.mindroom.stream_status': 'completed' };
        default:
          return event.getContent();
      }
    },
    isQuietMarker: (event) => event.getId() === '$quiet',
    isHidden: (event) => event.getId() === '$hidden',
    wakeBreaksBefore: () => undefined,
  });
  const prompt = { id: '$question', index: 0, text: '$question' };
  expect([...pairs]).toEqual([['$live', prompt], ['$finished', prompt]]);
});

it.each(['plain', 'formatted', 'pending', 'spoiler', 'removed', 'untrusted', 'hidden'])(
  'pairs only a visible trusted transcript with the original voice row: %s',
  (kind) => {
    const question = 'Why did the export fail?';
    const voice = message('$voice', VIEWER, {
      msgtype: 'm.audio',
      body: 'voice.ogg',
      url: 'mxc://example.org/voice',
      'org.matrix.msc3245.voice': {},
    });
    const echo = message('$echo', kind === 'untrusted' ? OTHER : AGENT, {
      'com.mindroom.visible_router_voice_echo': true,
      'com.mindroom.voice_source_event_id': '$voice',
      body: kind === 'pending' ? 'Router agent is transcribing…' : `🎤 ${question}`,
      ...(kind === 'formatted' && {
        body: 'Fallback text',
        format: 'org.matrix.custom.html',
        formatted_body: `<p>🎤 ${question}</p>`,
      }),
      ...(kind === 'spoiler' && {
        format: 'org.matrix.custom.html',
        formatted_body: `<span data-mx-spoiler>${question}</span>`,
      }),
    });
    if (kind === 'removed')
      echo.setUnsigned({ redacted_because: { type: 'm.room.redaction' } } as never);
    const input = {
      room: { roomId: ROOM } as Room,
      viewerId: VIEWER,
      events: [voice, echo, message('$answer')],
      getContent: (event: MatrixEvent) => event.getContent(),
    };
    const plan = planVoiceTranscripts({
      ...input,
      trustedAccountIds: new Set([AGENT]),
      ignored: new Set(),
      revealed: new Set(),
      expectsAnswer: () => false,
      hasThreadReplies: () => false,
    });
    const rows = {
      ...input,
      voiceEchoes: plan.byVoiceId,
      isHidden: (event: MatrixEvent) =>
        plan.hiddenEventIds.has(event.getId() ?? '') || (kind === 'hidden' && event === voice),
      isQuietMarker: () => false,
      wakeBreaksBefore: () => undefined,
    };
    const expected = kind === 'plain' || kind === 'formatted';
    expect([...indexStickyPrompts(rows)]).toEqual(
      expected ? [['$answer', { id: '$voice', index: 0, text: question }]] : []
    );
  }
);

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

it('pairs screenshot questions at the drawn anchor, including replies to the caption', () => {
  const room = new Room(ROOM, createClient({ baseUrl: 'https://example.org' }), VIEWER);
  const thread = { rel_type: 'm.thread', event_id: '$root' };
  const part = (index: number, role: 'attachment' | 'caption') => ({
    'm.relates_to': thread,
    [SUBMISSION_CONTENT_KEY]: { id: 'send', version: 2, index, total: 2, role, more: index === 0 },
  });
  const question = 'Why did the export fail?';
  const rows = [
    message('$screenshot', VIEWER, {
      ...part(0, 'attachment'),
      msgtype: 'm.image',
      body: 'screenshot.png',
      url: 'mxc://example.org/screenshot',
    }),
    message('$caption', VIEWER, { ...part(1, 'caption'), body: question }),
    message('$implicit', AGENT, { 'm.relates_to': thread }),
    message('$explicit', AGENT, {
      'm.relates_to': { ...thread, 'm.in_reply_to': { event_id: '$caption' } },
    }),
  ];
  const sends = attachmentSendRows({ room, rows });
  expect(sends.anchorByTail.get('$caption')).toBe('$screenshot');
  const options = {
    room,
    viewerId: VIEWER,
    events: rows,
    attachmentSends: sends,
    getContent: (event: MatrixEvent) => event.getContent(),
    isQuietMarker: () => false,
    isHidden: (event: MatrixEvent) => sends.hiddenEventIds.has(event.getId() ?? ''),
    wakeBreaksBefore: () => undefined,
  };
  const prompt = { id: '$screenshot', index: 0, text: question };
  expect([...indexStickyPrompts(options)]).toEqual([
    ['$implicit', prompt],
    ['$explicit', prompt],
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
  'Why does `a || b` return `b` here?',
  'What does a || b || c return?',
  'What does `a || b || c` return?',
])('keeps literal OR operators: %s', (body) => {
  expect(stickyPromptBody({ msgtype: 'm.text', body })).toBe(body);
});

it.each(['m.image', 'm.file'])('reads a native %s caption instead of the filename', (msgtype) => {
  const body = 'Why did the export fail?';
  expect(stickyPromptBody({ msgtype, body, filename: 'export.log' })).toBe(body);
});

it('does not preview the fallback of a canvas response receipt', () => {
  const content = buildCanvasResponseContent(
    {
      eventId: '$canvas',
      revisionEventId: '$edit',
      agentUserId: AGENT,
      agentName: 'Ops',
      threadId: '$root',
    },
    { label: 'Submitted', data: { email: 'sam@example.org' } }
  );
  expect(stickyPromptBody(content)).toBeUndefined();
});

const pasteMarker = createPasteMarker({
  id: 'paste-a3f19c',
  chars: 42,
  fileName: 'mindroom-paste-a3f19c.txt',
});

it('previews the question after a pasted log without its serialized marker', () => {
  const question = 'Why did the export fail?';
  const body = `${pasteMarker}\n\n${question}`;
  expect(
    stickyPromptBody({
      msgtype: 'm.text',
      body,
      format: 'org.matrix.custom.html',
      formatted_body: formatPasteMarkerTextAsHtml(body),
    })
  ).toBe(question);
});

it.each(['', '[[mindroom-paste:{}]]\n\nQuestion', '> Quoted text', '||secret||'])(
  'does not preview a paste caption with no safe question: %j',
  (caption) => {
    expect(
      stickyPromptBody({ msgtype: 'm.text', body: `${pasteMarker}\n\n${caption}` })
    ).toBeUndefined();
  }
);

it.each([
  { body: 'Hide ||secret||' },
  { body: '> Reference\n\nHide ||secret||' },
  { body: 'Plaintext secret', formatted_body: '<span DATA-MX-SPOILER="reason">secret</span>' },
  { body: 'Plaintext secret', formatted_body: '<DETAILS class="note">secret</DETAILS>' },
  { body: 'Question\n\n<details><summary>More</summary>secret</details>' },
  { body: 'Question\n\n<Details\nclass="note">secret</Details>' },
  { body: 'A filename', msgtype: 'm.image' },
  { body: 'export.log', filename: 'export.log', msgtype: 'm.file' },
  { body: 'A location', filename: 'location.txt', msgtype: 'm.location' },
  {
    body: 'Spoiler caption',
    filename: 'export.png',
    msgtype: 'm.image',
    [MEDIA_SPOILER_PROPERTY]: true,
  },
  {
    body: 'Hidden caption',
    filename: 'export.log',
    msgtype: 'm.file',
    formatted_body: '<span data-mx-spoiler>Hidden caption</span>',
  },
  {
    body: 'Paste card fallback',
    filename: 'mindroom-paste-a3f19c.txt',
    msgtype: 'm.file',
    url: 'mxc://example.org/paste',
  },
])('does not expose spoilers, disclosures, or attachment bodies: %j', (content) => {
  expect(stickyPromptBody({ msgtype: 'm.text', ...content })).toBeUndefined();
});
