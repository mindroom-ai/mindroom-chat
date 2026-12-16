import { expect, it } from 'vitest';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { deliveredRow } from './confirmedTranscript';

const roomId = '!sample:example.org';
const poster = '@mindroom_bot:example.org';
const viewer = '@me:example.org';

function fixture() {
  const mx = createClient({ baseUrl: 'https://example.org', userId: viewer });
  const room = new Room(roomId, mx, viewer);
  mx.store.storeRoom(room);
  room.updateMyMembership('join');
  const add = (...events: MatrixEvent[]) => room.addLiveEvents(events, { addToState: false });
  const delivered = (id: string | null = '$row') => deliveredRow(mx, roomId, 'recording', id);
  return { add, delivered, room };
}

const content = (callId = 'recording', linked = false) => ({
  msgtype: 'm.notice',
  body: 'Meeting',
  'io.mindroom.call': {
    call_id: callId,
    source: 'external',
    ...(linked && { ended_at: '2026-10-01T12:00:00Z', transcript_event_id: '$transcript' }),
  },
});

const redact = (id: string) =>
  new MatrixEvent({
    event_id: '$redaction',
    type: 'm.room.redaction',
    sender: poster,
    room_id: roomId,
    redacts: id,
    origin_server_ts: 3,
    content: {},
  });

const message = (id: string, sender: string, body: object, ts = 1) =>
  new MatrixEvent({
    event_id: id,
    type: 'm.room.message',
    sender,
    room_id: roomId,
    origin_server_ts: ts,
    content: body,
  });
const root = (call = 'recording', linked = false) => message('$row', poster, content(call, linked));
const edit = (sender = poster, id = '$edit') =>
  message(
    id,
    sender,
    {
      ...content('recording', true),
      body: '* Meeting',
      'm.relates_to': { rel_type: 'm.replace', event_id: '$row' },
      'm.new_content': content('recording', true),
    },
    2
  );

it.each(['missing', 'redacted', 'other-call'] as const)(
  'does not confirm an edit with a %s root',
  async (variant) => {
    const { add, delivered } = fixture();
    if (variant !== 'missing')
      await add(root(variant === 'other-call' ? 'different' : 'recording'));
    await add(edit());
    if (variant === 'redacted') await add(redact('$row'));
    expect(delivered()).toBeUndefined();
    expect(delivered(null)).toBeUndefined();
  }
);

it('only confirms the own replacement the Matrix SDK applies for the original trusted poster', async () => {
  const { add, delivered } = fixture();
  const original = root();
  await add(original);
  await add(edit('@mindroom_other:example.org'));
  expect(original.replacingEvent()).toBeNull();
  expect(delivered()).toBeUndefined();
  const replacement = edit(poster, '$own-edit');
  await add(replacement);
  await expect.poll(() => original.replacingEvent()).toBe(replacement);
  expect(delivered()).toBe('$row');
  expect(delivered(null)).toBe('$row');
  expect(delivered('$other-row')).toBeUndefined();
  await add(redact('$own-edit'));
  expect(delivered()).toBeUndefined();
});

it('recognizes a matching trusted root that already carries its transcript link', async () => {
  const { add, delivered } = fixture();
  await add(root('recording', true));
  expect(delivered()).toBe('$row');
  expect(delivered(null)).toBe('$row');
});
