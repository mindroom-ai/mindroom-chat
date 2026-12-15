import { MatrixEvent, Room, createClient, type IEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import fixture from '../../matrix/protocol/__fixtures__/thread-links-v1.json';
import { createThreadLinkIndex } from './threadLinkIndex';

const local = fixture.sameRoomOrigin.room_id;
const remote = fixture.unlink.room_id;
const author = fixture.sameRoomOrigin.sender;
const planning = { roomId: local, threadId: '$planning' };
const notes = { roomId: remote, threadId: '$notes' };
const setup = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: author });
  const rooms = [local, remote].map((id) => new Room(id, mx, author));
  rooms.forEach((room) => {
    mx.store.storeRoom(room);
    room.updateMyMembership('join');
  });
  const index = createThreadLinkIndex(mx);
  const event = (raw: Partial<IEvent>) =>
    new MatrixEvent({ origin_server_ts: 1, room_id: local, sender: author, ...raw });
  const put = (raw: Partial<IEvent>) => index.record(event(raw));
  const text = (id: string, content = {}, roomId = local) =>
    put({
      type: 'm.room.message',
      room_id: roomId,
      event_id: id,
      content: { msgtype: 'm.text', body: id, ...content },
    });
  const redact = (id: string, roomId = local) =>
    put({ event_id: `$redacts${id}`, room_id: roomId, type: 'm.room.redaction', redacts: id });
  const read = (endpoint = planning) => {
    index.flush();
    return index.connections(endpoint);
  };
  text(planning.threadId);
  text(notes.threadId, {}, remote);
  text('$suggestion', { 'm.relates_to': { rel_type: 'm.thread', event_id: planning.threadId } });
  return { index, put, text, redact, read, rooms, event };
};

describe('connected conversations', () => {
  it('pairs manual links by sender and endpoint, collapses duplicates and suppresses a tombstoned ID from either side', () => {
    const { put, read } = setup();
    const [first, second] = fixture.manualHalves;
    put(first!);
    put({ ...second, sender: '@someone:example.org' });
    expect(read()).toEqual([]);
    put({ ...second, event_id: '$real' });
    put({ ...second, event_id: '$duplicate' });
    expect(read()).toMatchObject([{ other: notes, evidence: [{ kind: 'manual' }] }]);
    expect(read(notes)).toMatchObject([{ other: planning }]);
    put(fixture.unlink);
    expect(read()).toEqual([]);
    put({ ...first, event_id: '$lateHalf' });
    expect(read(notes)).toEqual([]);
  });

  it('resolves both origin forms from originals and requires the actual source thread and room', () => {
    const { put, read, redact } = setup();
    put(fixture.crossRoomOrigin);
    expect(read(notes)).toEqual([]);
    put(fixture.crossRoomMarker);
    put(fixture.sameRoomOrigin);
    put({
      ...fixture.sameRoomOrigin,
      event_id: '$wrongAnchor',
      content: {
        ...fixture.sameRoomOrigin.content,
        'io.mindroom.origin': { v: 1, thread_id: '$planning', event_id: '$started' },
      },
    });
    expect(read()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          other: notes,
          evidence: [
            expect.objectContaining({ kind: 'sent', here: '$suggestion', there: '$crossSent' }),
          ],
        }),
        expect.objectContaining({
          other: { roomId: local, threadId: '$started' },
          evidence: [
            expect.objectContaining({ kind: 'started', here: '$suggestion', there: '$started' }),
          ],
        }),
      ])
    );
    expect(read()).toHaveLength(2);
    expect(read(notes)[0]?.evidence[0]).toMatchObject({ here: '$crossSent', there: '$suggestion' });
    redact('$suggestion');
    expect(read()).toEqual([]);
  });

  it('recomputes actual references through backfill, edits, replacement redaction and deletion, preserving other evidence', () => {
    const { put, text, read, redact } = setup();
    fixture.manualHalves.forEach(put);
    const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$planning' } };
    const permalink = `https://matrix.to/#/${remote}/$later`;
    text('$mention', {
      ...relation,
      body: `> <@casey:example.org> https://matrix.to/#/${remote}/$notes\n\nSee ${permalink}`,
    });
    expect(read()[0]?.evidence.map(({ kind }) => kind)).toEqual(['manual']);
    text('$later', { 'm.relates_to': { rel_type: 'm.thread', event_id: '$notes' } }, remote);
    expect(read()[0]?.evidence).toMatchObject([
      { kind: 'manual' },
      { kind: 'reference', here: '$mention', there: '$later' },
    ]);
    expect(read(notes)[0]?.evidence[1]).toMatchObject({
      here: '$later',
      there: '$mention',
      outgoing: false,
    });
    put({
      type: 'm.room.message',
      event_id: '$edit',
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: '* removed',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$mention' },
        'm.new_content': { msgtype: 'm.text', body: 'removed' },
      },
    });
    expect(read()[0]?.evidence.map(({ kind }) => kind)).toEqual(['manual']);
    redact('$edit');
    expect(read()[0]?.evidence).toHaveLength(2);
    redact('$mention');
    expect(read()[0]?.evidence.map(({ kind }) => kind)).toEqual(['manual']);
  });

  it('withdraws a departed room, even when a late read still contains its root and halves', () => {
    const { put, text, read, index, rooms } = setup();
    fixture.manualHalves.forEach(put);
    expect(read()).toHaveLength(1);
    rooms[1]!.updateMyMembership('leave');
    index.forgetRoom(remote);
    text(notes.threadId, {}, remote);
    fixture.manualHalves.forEach(put);
    expect(read()).toEqual([]);
  });
});

describe('evidence owners and ambiguity', () => {
  it('reuses SDK-owned copies and bounds detached messages during long sessions', () => {
    const { index, rooms, event, text } = setup();
    const room = rooms[0]!;
    const placed = room.addKnownEvent(
      event({
        type: 'm.room.message',
        event_id: '$placed',
        content: { msgtype: 'm.text', body: 'SDK-owned' },
      })
    );
    index.record(placed);
    index.record(event({ ...placed.event }), false);
    expect(index.event(local, '$placed')).toBe(placed);
    text('$earlyDetached');
    for (let i = 0; i < 2048; i += 1) text(`$ordinary-${i}`);
    expect(index.event(local, '$earlyDetached')).toBeUndefined();
    expect(index.event(local, '$ordinary-2047')).toBeDefined();
    expect(index.event(local, '$placed')).toBe(placed);
    room.forgetKnownEvent('$placed');
    expect(index.event(local, '$placed')).toBeUndefined();
  });

  it('does not show an ID paired with three distinct roots, or accept a tombstone from elsewhere', () => {
    const { put, read, text, redact } = setup();
    fixture.manualHalves.forEach(put);
    text('$unrelated');
    put({
      ...fixture.unlink,
      room_id: local,
      content: {
        ...fixture.unlink.content,
        'm.relates_to': { rel_type: 'm.reference', event_id: '$unrelated' },
      },
    });
    expect(read()).toHaveLength(1);
    put({
      ...fixture.manualHalves[0]!,
      event_id: '$extra',
      content: {
        ...fixture.manualHalves[0]!.content,
        'm.relates_to': { rel_type: 'm.reference', event_id: '$unrelated' },
      },
    });
    expect(read()).toEqual([]);
    redact('$extra');
    expect(read()).toHaveLength(1);
  });

  it('honors originals through edits but never counts reply fallback or non-message references', () => {
    const { put, read, text } = setup();
    const href = `https://matrix.to/#/${remote}/$notes`;
    put(fixture.sameRoomOrigin);
    put({
      type: 'm.room.message',
      event_id: '$rename',
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: '* An updated title',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$started' },
        'm.new_content': { msgtype: 'm.text', body: 'An updated title' },
      },
    });
    text('$quoted', {
      format: 'org.matrix.custom.html',
      formatted_body: `<mx-reply><a href="${href}">quoted</a></mx-reply><p>Looks good</p>`,
    });
    text('$html', {
      format: 'org.matrix.custom.html',
      formatted_body: `<p><a href="${href}">Open the notes</a></p>`,
    });
    expect(read()).toMatchObject([{ evidence: [{ kind: 'started', there: '$started' }] }]);
    expect(read(notes)).toMatchObject([
      { other: { threadId: '$html' }, evidence: [{ kind: 'reference', there: '$html' }] },
    ]);
  });
});
