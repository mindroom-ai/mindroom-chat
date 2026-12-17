import { afterEach, expect, it, vi } from 'vitest';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { awaitTranscript, deliveredRow } from './confirmedTranscript';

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
  const fetchRoot = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root().event);
  const abort = new AbortController();
  const wait = (id: string | null = '$row') =>
    awaitTranscript(mx, roomId, { callId: 'recording', rowEventId: id }, abort.signal);
  const evict = async () => {
    await add(root());
    room.resetLiveTimeline('back', null);
    expect(room.findEventById('$row')).toBeUndefined();
  };
  return { add, delivered, room, fetchRoot, abort, wait, evict };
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

afterEach(() => vi.useRealTimers());

it.each(['$row', null])(
  'recovers a trusted final edit after the real SDK evicts its root (receipt row: %s)',
  async (rowId) => {
    vi.useFakeTimers();
    const t = fixture();
    await t.add(root());
    const pending = t.wait(rowId);
    expect(t.fetchRoot).not.toHaveBeenCalled();
    t.room.resetLiveTimeline('back', null);
    expect(t.room.findEventById('$row')).toBeUndefined();
    await t.add(edit());
    await vi.advanceTimersByTimeAsync(1_500);
    expect(t.fetchRoot).toHaveBeenCalledExactlyOnceWith(roomId, '$row', {
      abortSignal: expect.any(AbortSignal),
    });
    await expect(pending).resolves.toBe('$row');
  }
);

it('uses an off-timeline SDK root without making a fetch', async () => {
  const t = fixture();
  await t.evict();
  t.room.addKnownEvent(root());
  await t.add(edit());
  await expect(t.wait()).resolves.toBe('$row');
  expect(t.fetchRoot).not.toHaveBeenCalled();
});

it.each(['untrusted', 'wrong target', 'redacted edit', 'wrong call edit', 'not final'] as const)(
  'does not fetch a root for a %s edit',
  async (kind) => {
    vi.useFakeTimers();
    const t = fixture();
    const final = edit(kind === 'untrusted' ? '@stranger:example.org' : poster);
    if (kind === 'wrong call edit' || kind === 'not final')
      final.event.content!['m.new_content'] = content(
        kind === 'wrong call edit' ? 'other' : 'recording',
        kind !== 'not final'
      );
    await t.add(final);
    if (kind === 'redacted edit') await t.add(redact('$edit'));
    const pending = t.wait(kind === 'wrong target' ? '$other' : '$row');
    await vi.advanceTimersByTimeAsync(4_500);
    expect(t.fetchRoot).not.toHaveBeenCalled();
    t.abort.abort();
    await expect(pending).resolves.toBeUndefined();
  }
);

it.each([
  'different room',
  'other sender',
  'other call',
  'itself an edit',
  'redacted',
  'unavailable',
] as const)('does not confirm a %s fetched root and never retries', async (kind) => {
  vi.useFakeTimers();
  const t = fixture();
  await t.evict();
  await t.add(edit());
  const original =
    kind === 'itself an edit'
      ? edit(poster, '$row')
      : root(kind === 'other call' ? 'other' : 'recording');
  if (kind === 'different room') original.event.room_id = '!wrong:example.org';
  if (kind === 'other sender') original.event.sender = '@mindroom_other:example.org';
  if (kind === 'redacted') original.makeRedacted(redact('$row'), t.room);
  if (kind === 'unavailable') t.fetchRoot.mockRejectedValue(new Error('not found'));
  else t.fetchRoot.mockResolvedValue(original.event);
  const pending = t.wait();
  const done = vi.fn();
  void pending.then(done);
  await vi.advanceTimersByTimeAsync(4_500);
  expect(t.fetchRoot).toHaveBeenCalledOnce();
  expect(done).not.toHaveBeenCalled();
  t.abort.abort();
  await expect(pending).resolves.toBeUndefined();
});

it.each(['abort', 'leave', 'redact root', 'redact edit', 'supersede'] as const)(
  'does not confirm when %s races the fetch',
  async (race) => {
    vi.useFakeTimers();
    const t = fixture();
    await t.evict();
    await t.add(edit());
    let finish!: (value: MatrixEvent['event']) => void;
    t.fetchRoot.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const pending = t.wait();
    const done = vi.fn();
    void pending.then(done);
    const signal = t.fetchRoot.mock.lastCall?.[2]?.abortSignal;
    expect(signal?.aborted).toBe(false);
    if (race === 'abort') {
      t.abort.abort();
      expect(signal?.aborted).toBe(true);
    } else if (race === 'leave') t.room.updateMyMembership('leave');
    else if (race === 'supersede') {
      const newer = edit(poster, '$later');
      newer.event.origin_server_ts = 4;
      newer.event.content!['m.new_content'] = content();
      await t.add(newer);
    } else await t.add(redact(race === 'redact root' ? '$row' : '$edit'));
    finish(root().event);
    await vi.advanceTimersByTimeAsync(1_500);
    if (race !== 'abort') expect(done).not.toHaveBeenCalled();
    t.abort.abort();
    await expect(pending).resolves.toBeUndefined();
  }
);
