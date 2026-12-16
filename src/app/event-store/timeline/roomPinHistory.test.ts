import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { pinUpdateTargets, historicalPinsByRow, includeHiddenPinAnchors } from './roomPinHistory';
import { isImportSetup, readImportHistory } from '../../matrix/protocol/importHistory';

const roomId = '!garden:example.org';
const creator = '@river:example.org';
const extraCreator = '@fern:example.org';
const at = 1775639700000;
const pin = { id: 'note-1', at, actor: creator, target: '$original', after: '$earlier' };
const content = {
  version: 1,
  pins: [pin],
  pin_batches: ['$batch'],
  setup: ['$initialJoin', '$initialName'],
};
const create = new MatrixEvent({
  event_id: '$create',
  room_id: roomId,
  type: 'm.room.create',
  state_key: '',
  sender: creator,
  content: { room_version: '12', additional_creators: [extraCreator] },
});
const metadata = (overrides = {}) =>
  new MatrixEvent({
    event_id: '$metadata',
    room_id: roomId,
    type: 'io.mindroom.import_history',
    state_key: '',
    sender: extraCreator,
    content,
    ...overrides,
  });
const message = (id: string, offset: number, reply = false, room = roomId) =>
  new MatrixEvent({
    event_id: id,
    room_id: room,
    type: 'm.room.message',
    sender: creator,
    origin_server_ts: at + offset,
    content: {
      body: 'Water the seedlings',
      msgtype: 'm.text',
      ...(reply ? { 'm.relates_to': { rel_type: 'm.thread', event_id: '$earlier' } } : {}),
    },
  });
const pinState = (pinned: unknown, unsigned = {}) =>
  new MatrixEvent({
    event_id: '$pins',
    room_id: roomId,
    type: 'm.room.pinned_events',
    state_key: '',
    sender: creator,
    content: { pinned },
    unsigned,
  });

describe('native pin history', () => {
  it('returns the snapshot without a predecessor and distinct additions with one', () => {
    expect(pinUpdateTargets(pinState(['$first']))).toEqual(['$first']);
    expect(
      pinUpdateTargets(
        pinState(['$first', '$second', '$third', '$second'], {
          prev_content: { pinned: ['$first'] },
        })
      )
    ).toEqual(['$second', '$third']);
  });

  it('does not mistake a reorder, a removal or an unknown predecessor for an addition', () => {
    expect(
      pinUpdateTargets(
        pinState(['$second', '$first'], {
          prev_content: { pinned: ['$first', '$second', '$third'] },
        })
      )
    ).toEqual([]);
    expect(pinUpdateTargets(pinState(['$first'], { replaces_state: '$unavailable' }))).toEqual([]);
    expect(
      pinUpdateTargets(pinState(['$first'], { prev_content: { pinned: 'unavailable' } }))
    ).toEqual([]);
    expect(pinUpdateTargets(pinState('$first'))).toEqual([]);
  });

  it('keeps valid additions when either pin list has malformed entries', () => {
    expect(pinUpdateTargets(pinState([false, '$first', '$', '$first']))).toEqual(['$first']);
    expect(
      pinUpdateTargets(
        pinState(['$first', '$second', 4, '$second'], {
          prev_content: { pinned: [null, '$first', 'no sigil'] },
        })
      )
    ).toEqual(['$second']);
  });
});

describe('import history', () => {
  it('accepts the fixture from a v12 additional creator and preserves a null actor', () => {
    expect(readImportHistory(roomId, metadata(), create)?.pins).toEqual([pin]);
    const anonymous = { ...pin, actor: null };
    expect(
      readImportHistory(roomId, metadata({ content: { ...content, pins: [anonymous] } }), create)
        ?.pins
    ).toEqual([anonymous]);
  });

  it('rejects foreign rooms, unauthorised writers, malformed and oversized snapshots', () => {
    expect(
      readImportHistory(roomId, metadata({ room_id: '!elsewhere:example.org' }), create)
    ).toBeUndefined();
    expect(
      readImportHistory(roomId, metadata({ sender: '@new:example.org' }), create)
    ).toBeUndefined();
    expect(
      readImportHistory(
        roomId,
        metadata({ content: { ...content, pins: [{ ...pin, actor: undefined }] } }),
        create
      )
    ).toBeUndefined();
    expect(
      readImportHistory(roomId, metadata({ content: { ...content, pins: [pin, pin] } }), create)
    ).toBeUndefined();
    expect(
      readImportHistory(
        roomId,
        metadata({ content: { ...content, pins: [{ ...pin, id: 'é'.repeat(30_000) }] } }),
        create
      )
    ).toBeUndefined();
  });

  it('attaches to the actual anchor page, not the target, a state row, a foreign copy or the tail', () => {
    const earlier = message('$earlier', -10);
    const original = message('$original', -20);
    const live = message('$live', 10);
    const place = (...events: MatrixEvent[]) =>
      historicalPinsByRow(roomId, events, [pin], false, () => false);
    expect([...place(original, earlier, live)]).toEqual([['$earlier', [pin]]]);
    expect(place(original, live).size).toBe(0);
    expect(place(message('$earlier', -10, true), live).size).toBe(0);
    expect(place(message('$earlier', -10, false, '!elsewhere:example.org'), live).size).toBe(0);
  });

  it('lets intervening Classic replies precede a notice without moving other rows', () => {
    const earlier = message('$earlier', -10);
    const before = message('$reply-before', -1, true);
    const after = message('$reply-after', 1, true);
    const live = message('$live', 10);
    expect([
      ...historicalPinsByRow(roomId, [earlier, before, after, live], [pin], true, () => false),
    ]).toEqual([['$reply-before', [pin]]]);
    expect([
      ...historicalPinsByRow(
        roomId,
        [earlier, before, after, live],
        [pin],
        true,
        (event) => event === before
      ),
    ]).toEqual([['$earlier', [pin]]]);
  });

  it.each([false, true])(
    'keeps a pin anchored to its redacted target in the loaded page (Classic: %s)',
    (classic) => {
      const room = new Room(roomId, createClient({ baseUrl: 'https://example.org' }), creator);
      const timelineSet = room.getUnfilteredTimelineSet();
      const original = message('$original', -20);
      const next = message('$next', 10);
      const pinnedHere = { ...pin, after: '$original' };
      original.makeRedacted(
        new MatrixEvent({ type: 'm.room.redaction', redacts: '$original' }),
        room
      );
      for (const event of [original, next]) timelineSet.addLiveEvent(event, { addToState: false });
      const visible = [{ event: next, absoluteIndex: 1 }];
      const canUseHiddenAnchor = (event: MatrixEvent) => event.isRedacted();
      const place = (showHidden: boolean) => {
        const events = includeHiddenPinAnchors(
          [timelineSet.getLiveTimeline()],
          showHidden ? [{ event: original, absoluteIndex: 0 }, ...visible] : visible,
          new Set(['$original']),
          classic,
          canUseHiddenAnchor
        );
        return historicalPinsByRow(
          roomId,
          events,
          [pinnedHere],
          classic,
          (event) => !showHidden && event.isRedacted(),
          canUseHiddenAnchor
        );
      };
      expect([...place(false)]).toEqual([[undefined, [pinnedHere]]]);
      expect([...place(true)]).toEqual([['$original', [pinnedHere]]]);
      expect(visible.map(({ event }) => event.getId())).toEqual(['$next']);
    }
  );

  it('recognises exact setup actions but not a rename, profile update or departure', () => {
    const history = readImportHistory(roomId, metadata(), create)!;
    const join = (unsigned = {}, sender = creator, membership = 'join') =>
      new MatrixEvent({
        type: 'm.room.member',
        room_id: roomId,
        event_id: '$initialJoin',
        state_key: creator,
        sender,
        content: { membership },
        unsigned,
      });
    const name = (unsigned = {}) =>
      new MatrixEvent({
        type: 'm.room.name',
        room_id: roomId,
        event_id: '$initialName',
        state_key: '',
        content: { name: 'Garden' },
        unsigned,
      });
    expect(isImportSetup(roomId, join(), history)).toBe(true);
    expect(isImportSetup(roomId, name(), history)).toBe(true);
    expect(isImportSetup(roomId, join({ prev_content: { membership: 'join' } }), history)).toBe(
      false
    );
    expect(
      isImportSetup(
        roomId,
        join({ prev_content: { membership: 'join' } }, extraCreator, 'leave'),
        history
      )
    ).toBe(false);
    expect(isImportSetup(roomId, name({ prev_content: { name: 'Original' } }), history)).toBe(
      false
    );
    expect(isImportSetup(roomId, message('$initialJoin', 0), history)).toBe(false);
  });

  it('hides only corroborated initial invite, join and leave transitions', () => {
    const setup = ['$invite', '$join', '$leave'];
    const history = readImportHistory(
      roomId,
      metadata({ content: { ...content, setup } }),
      create
    )!;
    const member = (membership: string, unsigned = {}) =>
      new MatrixEvent({
        type: 'm.room.member',
        room_id: roomId,
        event_id: `$${membership}`,
        state_key: extraCreator,
        sender: membership === 'invite' ? creator : extraCreator,
        content: { membership },
        unsigned,
      });
    const hidden = (event: MatrixEvent) => isImportSetup(roomId, event, history);
    const after = (membership: string, predecessor = `$${membership}`) => ({
      replaces_state: predecessor,
      prev_content: { membership },
    });
    expect(hidden(member('invite'))).toBe(true);
    expect(hidden(member('join', after('invite')))).toBe(true);
    expect(hidden(member('leave', after('join')))).toBe(true);
    expect(hidden(member('invite', after('leave')))).toBe(false);
    expect(hidden(member('join', { replaces_state: '$unknown' }))).toBe(false);
    expect(hidden(member('join', after('invite', '$unlisted-invite')))).toBe(false);
    expect(hidden(member('leave', after('join', '$unlisted-join')))).toBe(false);
  });
});
