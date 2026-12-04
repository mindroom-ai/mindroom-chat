import { MatrixEvent, type EventTimelineSet, type Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { timelineFindEntries } from './timelineFindEntries';
import {
  buildTimelineFindIndex,
  extractSearchableFields,
  resolveActiveMatchIndex,
} from './timelineFindIndex';

const message = (
  eventId: string,
  content: Record<string, unknown>,
  overrides: ConstructorParameters<typeof MatrixEvent>[0] = {}
) =>
  new MatrixEvent({
    event_id: eventId,
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    origin_server_ts: 1,
    type: 'm.room.message',
    content: { msgtype: 'm.text', ...content },
    ...overrides,
  });

it('resolves the latest relation edit, trimming the quote and never indexing the edit row', () => {
  const event = message('$source', { body: 'original' });
  const edit = message(
    '$edit',
    {
      body: '* edit fallback',
      'm.new_content': { msgtype: 'm.text', body: '> <@bob:example.org> quote\n\nEdited reply' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$source' },
    },
    { origin_server_ts: 2 }
  );
  const timelineSet = {
    relations: { getChildEventsForEvent: () => ({ getRelations: () => [edit] }) },
  } as unknown as EventTimelineSet;
  expect(extractSearchableFields({ event, timelineSet })).toEqual([
    { field: 'body', text: 'Edited reply' },
  ]);
  expect(extractSearchableFields({ event: edit, showSender: true, senderName: 'Alice' })).toEqual(
    []
  );
});

it('indexes sanitized HTML instead of the plain fallback, preserving inline words and block spacing', () => {
  const event = message('$html', {
    body: 'plain fallback',
    format: 'org.matrix.custom.html',
    formatted_body:
      '<mx-reply>old quote</mx-reply><p>Hel<strong>lo</strong> &amp; world</p>\n<p>Again</p>' +
      '<script>script text</script><details><summary>More</summary>hidden text</details>',
  });
  expect(extractSearchableFields({ event })).toEqual([
    { field: 'body', text: 'Hello & world Again More' },
  ]);
});

it('indexes the shown sender, media body, distinct filename and voice transcript once', () => {
  const event = message('$media', {
    msgtype: 'm.audio',
    body: 'Recording',
    filename: 'voice.ogg',
    url: 'mxc://example.org/a',
    info: { mimetype: 'audio/ogg' },
  });
  const entry = { event, senderName: 'Alice', showSender: true, voiceTranscript: 'Hello there' };
  expect(extractSearchableFields(entry)).toEqual([
    { field: 'sender', text: 'Alice' },
    { field: 'body', text: 'voice.ogg' },
    { field: 'caption', text: 'Recording' },
    { field: 'transcript', text: 'Hello there' },
  ]);
  expect(
    extractSearchableFields({ ...entry, showSender: false }).map(({ field }) => field)
  ).toEqual(['body', 'caption', 'transcript']);
  expect(
    extractSearchableFields({
      event: message('$file', {
        msgtype: 'm.file',
        body: 'file',
        filename: 'file',
        url: 'mxc://example.org/a',
      }),
    })
  ).toEqual([{ field: 'body', text: 'file' }]);
});

it('skips redacted events, state events and reactions even when a body is present', () => {
  const redaction = {
    event_id: '$redaction',
    room_id: '!room:example.org',
    origin_server_ts: 2,
    sender: '@alice:example.org',
    type: 'm.room.redaction',
    content: {},
    unsigned: {},
  };
  const redacted = message(
    '$redacted',
    { body: 'redacted' },
    { unsigned: { redacted_because: redaction } }
  );
  const reaction = message('$reaction', { body: 'reaction' }, { type: 'm.reaction' });
  const state = message('$name', { body: 'name' }, { type: 'm.room.name', state_key: '' });
  for (const event of [redacted, reaction, state]) {
    expect(extractSearchableFields({ event, senderName: 'Alice', showSender: true })).toEqual([]);
  }
});

it('gives literal non-overlapping matches stable field, event and global ordinals', () => {
  const first = {
    event: message('$one', { body: 'a.a.a.a' }),
    senderName: 'A.A',
    showSender: true,
  };
  const second = { event: message('$two', { body: 'ends with A.a' }) };
  expect(buildTimelineFindIndex([first, second], 'a.a')).toEqual([
    {
      eventId: '$one',
      field: 'sender',
      occurrenceInField: 0,
      occurrenceInEvent: 0,
      globalIndex: 0,
    },
    { eventId: '$one', field: 'body', occurrenceInField: 0, occurrenceInEvent: 1, globalIndex: 1 },
    { eventId: '$one', field: 'body', occurrenceInField: 1, occurrenceInEvent: 2, globalIndex: 2 },
    { eventId: '$two', field: 'body', occurrenceInField: 0, occurrenceInEvent: 0, globalIndex: 3 },
  ]);
  expect(buildTimelineFindIndex([first, second], ' a.a').map(({ eventId }) => eventId)).toEqual([
    '$two',
  ]);
  expect(buildTimelineFindIndex([first, second], '  ')).toEqual([]);
});

it('keeps the selected occurrence over older prepends and falls back deterministically', () => {
  const older = { event: message('$older', { body: 'yes' }) };
  const first = { event: message('$first', { body: 'yes yes' }) };
  const last = { event: message('$last', { body: 'yes' }) };
  const previous = buildTimelineFindIndex([first, last], 'yes')[1];
  const matches = buildTimelineFindIndex([older, first, last], 'yes');
  expect(resolveActiveMatchIndex(matches, previous, new Set(['$last']))).toBe(2);
  expect(resolveActiveMatchIndex(matches, undefined, new Set(['$first', '$last']))).toBe(1);
  expect(resolveActiveMatchIndex(matches, undefined, new Set(['$not-found']))).toBe(3);
  expect(resolveActiveMatchIndex(matches, undefined)).toBe(3);
  const edited = buildTimelineFindIndex(
    [older, { event: message('$first', { body: 'yes' }) }, last],
    'yes'
  );
  expect(resolveActiveMatchIndex(edited, previous, new Set(['$last']))).toBe(1);
  expect(resolveActiveMatchIndex([], previous)).toBe(-1);
});

it('indexes a grouped sender only for a layout that actually shows that sender', () => {
  const room = { getMember: () => null } as unknown as Room;
  const options = {
    events: [message('$a', { body: 'One' }), message('$b', { body: 'Two' })],
    isSkipped: () => false,
    roomFor: () => room,
    timelineSetFor: () => undefined,
    voiceEchoes: new Map(),
  };
  expect(
    buildTimelineFindIndex(timelineFindEntries(options), 'alice').map((m) => m.eventId)
  ).toEqual(['$a']);
  expect(
    buildTimelineFindIndex(
      timelineFindEntries({ ...options, alwaysShowSender: true }),
      'alice'
    ).map((m) => m.eventId)
  ).toEqual(['$a', '$b']);
});
