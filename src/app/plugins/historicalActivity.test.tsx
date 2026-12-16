// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { createClient, EventStatus, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../config/useClientConfig';
import ar from '../i18n/locales/ar.json';
import en from '../i18n/locales/en.json';
import { installEventContentGuard } from '../matrix/protocol/untrustedContent';
import { useHistoricalActivity } from './historicalActivity';

const { match } = vi.hoisted(() => ({ match: vi.fn() }));
vi.mock('./pluginEntries', () => ({
  pluginEntries: [
    { id: 'example-archive', version: '1.0.0', plugin: { matchHistoricalActivity: match } },
  ],
}));

const ROOM = '!archive:example.org';
const VIEWER = '@reader:example.org';
const SENDER = '@archivist:example.org';
const BODY = 'Archive opened <b>for review</b>';
const archived = { msgtype: 'm.text', body: BODY, 'org.example.source_event': 'archive:status:000042' };
const event = (overrides: Partial<IEvent> = {}) =>
  new MatrixEvent({
    event_id: '$old',
    room_id: ROOM,
    sender: SENDER,
    type: 'm.room.message',
    origin_server_ts: 1000,
    content: archived,
    ...overrides,
  });
const create = (overrides: Partial<IEvent> = {}) =>
  event({
    event_id: '$create',
    type: 'm.room.create',
    state_key: '',
    origin_server_ts: 2000,
    content: { 'org.example.archive_version': 1 },
    ...overrides,
  });

const language = createInstance();

const reader = (creation: MatrixEvent | null = create(), config?: ClientConfig) => {
  const client = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
  const room = new Room(ROOM, client, VIEWER);
  if (creation) room.currentState.setStateEvents([creation]);
  const timelineSet = room.getUnfilteredTimelineSet();
  const { result } = renderHook(() => useHistoricalActivity(room, timelineSet, VIEWER, config), {
    wrapper: ({ children }) => <I18nextProvider i18n={language}>{children}</I18nextProvider>,
  });
  return { read: (row: MatrixEvent) => result.current?.(row), room };
};

beforeEach(async () => {
  match.mockReset();
  await language.init({
    lng: 'en',
    fallbackLng: 'en',
    resources: { en: { translation: en }, ar: { translation: ar } },
  });
});
afterEach(cleanup);

it('passes original room creation and event metadata to the opt-in matcher', () => {
  match.mockImplementation(
    ({ content, roomCreate }) =>
      roomCreate.content['org.example.archive_version'] === 1 &&
      content['org.example.source_event'] === 'archive:status:000042'
  );
  const { read } = reader();
  expect(read(event())).toBe(BODY);
  expect(match).toHaveBeenCalledWith({
    eventId: '$old',
    roomId: ROOM,
    sender: SENDER,
    type: 'm.room.message',
    originServerTs: 1000,
    content: archived,
    roomCreate: { originServerTs: 2000, content: { 'org.example.archive_version': 1 } },
  });
  const unstamped = event({
    content: { ...archived, 'org.example.source_event': 'archive:message:000042' },
  });
  expect(read(unstamped)).toBeUndefined();
});

it('localizes a join without interpreting its literal handle', async () => {
  match.mockReturnValue({ kind: 'join', handle: 'river &amp; </b>\u202E' });
  const { read } = reader();
  expect(read(event())).toEqual({
    kind: 'join',
    sentence: ['', 'river &amp; </b><U+202E>', ' joined the room'],
  });
  await act(async () => {
    await language.changeLanguage('ar');
  });
  expect(read(event())).toEqual({
    kind: 'join',
    sentence: ['انضم ', 'river &amp; </b><U+202E>', ' إلى الغرفة'],
  });
});

it.each([
  { kind: 'leave', handle: 'river' },
  { kind: 'join', handle: 1 },
  { kind: 'join', handle: ' ' },
])('ignores an invalid activity result: %j', (invalid) => {
  match.mockReturnValue(invalid);
  expect(reader().read(event())).toBeUndefined();
});

it('does not ask about forged live records, invalid timestamps or non-original plain text', () => {
  match.mockReturnValue(true);
  const { read, room } = reader();
  const pending = event();
  pending.setStatus(EventStatus.SENDING);
  const redacted = event();
  redacted.makeRedacted(event({ type: 'm.room.redaction' }), room);
  for (const row of [
    event({ origin_server_ts: Date.now(), content: { ...archived, origin_server_ts: 1000 } }),
    event({ origin_server_ts: 2000 }),
    event({ origin_server_ts: undefined }),
    event({ origin_server_ts: NaN }),
    event({ sender: '@archivist:example.net' }),
    event({ room_id: '!other:example.org' }),
    event({ event_id: '~pending' }),
    event({ state_key: '' }),
    event({ type: 'm.room.member' }),
    event({ content: { ...archived, msgtype: 'm.notice' } }),
    event({ content: { ...archived, formatted_body: '<b>Example</b>' } }),
    event({ content: { ...archived, 'm.new_content': [] } }),
    event({
      content: { ...archived, 'm.relates_to': { 'm.in_reply_to': { event_id: '$earlier' } } },
    }),
    pending,
    redacted,
  ])
    expect(read(row)).toBeUndefined();
  expect(match).not.toHaveBeenCalled();
});

it('rejects a malformed original relation even when the content guard drops it', () => {
  installEventContentGuard();
  match.mockReturnValue(true);
  const { read } = reader();
  const row = event({ content: { ...archived, 'm.relates_to': null as never } });
  expect(row.getWireContent()).toEqual(archived);
  expect(read(row)).toBeUndefined();
  expect(match).not.toHaveBeenCalled();
});

it('fails open without valid creation metadata, when disabled, and when the predicate fails', () => {
  match.mockImplementation(() => {
    throw new Error('Unknown import format');
  });
  const disabled = { plugins: { 'example-archive': { enabled: false } } } as ClientConfig;
  for (const [creation, config] of [
    [null, undefined],
    [create({ origin_server_ts: undefined }), undefined],
    [create(), disabled],
  ] as const)
    expect(reader(creation, config).read(event())).toBeUndefined();
  expect(match).not.toHaveBeenCalled();
  expect(reader().read(event())).toBeUndefined();
  expect(match).toHaveBeenCalledOnce();
});

it('keeps a replacement and its target as ordinary speech, including when only the relation index knows the edit', () => {
  match.mockReturnValue(true);
  const { read, room } = reader();
  const base = event();
  const replacement = event({
    event_id: '$edit',
    origin_server_ts: 1500,
    content: {
      ...archived,
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Revised',
        'org.example.source_event': 'archive:status:000042',
      },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$old' },
    },
  });
  expect(read(base)).toBe(BODY);
  match.mockClear();
  room.relations.aggregateChildEvent(replacement);
  expect(read(base)).toBeUndefined();
  expect(read(replacement)).toBeUndefined();
  expect(match).not.toHaveBeenCalled();
});
