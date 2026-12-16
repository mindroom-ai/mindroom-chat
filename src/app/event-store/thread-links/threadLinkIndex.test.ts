import {
  ClientEvent,
  createClient,
  KnownMembership,
  MatrixEvent,
  Room,
  RoomEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../../threads/open/test-utils/deferred';
import { discoverThreadLinks } from './threadLinkHistory';
import fixture from '../../matrix/protocol/__fixtures__/thread-links-v1.json';
import { observeThreadLinks, threadLinkIndex } from './threadLinkIndex';

const [a, b] = (fixture.manualHalves as [typeof fixture.unlink, typeof fixture.unlink]).map(
  (half) => ({ ...half, origin_server_ts: 1, unsigned: {} })
) as [IEvent & typeof fixture.unlink, IEvent & typeof fixture.unlink];
const endpoint = (raw: typeof a) => ({
  roomId: raw.room_id,
  threadId: raw.content['m.relates_to'].event_id,
});
const source = endpoint(a);
const other = endpoint(b);

function setup() {
  const mx = createClient({ baseUrl: 'https://example.org', userId: a.sender });
  const addRoom = (roomId: string) => {
    const room = new Room(roomId, mx, a.sender);
    room.updateMyMembership(KnownMembership.Join);
    mx.store.storeRoom(room);
    return room;
  };
  const work = addRoom(a.room_id);
  const notes = addRoom(b.room_id);
  return { mx, work, notes, addRoom, index: threadLinkIndex(mx) };
}

describe('the thread link marker projection', () => {
  it('requires two different endpoints and binds a pair to its sender', () => {
    const { index } = setup();
    index.record(new MatrixEvent(a));
    index.record(new MatrixEvent({ ...a, event_id: '$copy' }));
    index.record(new MatrixEvent({ ...b, event_id: '$spoof', sender: '@other:example.org' }));
    expect(index.connections(source)).toEqual([]);
    index.record(new MatrixEvent(b));
    index.record(new MatrixEvent(b));
    expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }]);
    expect(index.connections(other)).toEqual([{ other: source, ids: [a.content.id] }]);
    index.record(
      new MatrixEvent({
        ...b,
        event_id: '$extra',
        content: {
          ...b.content,
          'm.relates_to': { rel_type: 'm.reference', event_id: '$different' },
        },
      })
    );
    expect(index.connections(source)).toEqual([]);
  });

  it('groups duplicate explicit pairs and unlinks only the matched ID at an endpoint', () => {
    const { index } = setup();
    const another = 'b'.repeat(64);
    for (const raw of [a, b]) {
      index.record(new MatrixEvent(raw));
      index.record(
        new MatrixEvent({
          ...raw,
          event_id: `${raw.event_id}Again`,
          content: { ...raw.content, id: another },
        })
      );
    }
    index.record(
      new MatrixEvent({
        ...fixture.unlink,
        event_id: '$unrelated',
        content: {
          ...fixture.unlink.content,
          'm.relates_to': { rel_type: 'm.reference', event_id: '$different' },
        },
      })
    );
    expect(index.connections(source)).toEqual([{ other, ids: [a.content.id, another] }]);
    index.record(new MatrixEvent(fixture.unlink));
    expect(index.connections(other)).toEqual([{ other: source, ids: [another] }]);
  });

  it('updates on ignore, redaction and leave, then stops observing on unmount', () => {
    const { index, mx, notes } = setup();
    const stop = observeThreadLinks(mx);
    const changed = vi.fn();
    const unsubscribe = index.subscribe(changed);
    const emit = (raw: typeof a) => mx.emit(ClientEvent.Event, new MatrixEvent(raw));
    emit(a);
    emit(b);
    expect(index.connections(source)).toHaveLength(1);
    const ignore = vi.spyOn(mx, 'isUserIgnored').mockReturnValue(true);
    const accountData = new MatrixEvent({ type: 'm.ignored_user_list' });
    mx.emit(ClientEvent.AccountData, accountData);
    expect(index.connections(source)).toEqual([]);
    expect(changed).toHaveBeenCalled();
    ignore.mockReturnValue(false);
    mx.emit(ClientEvent.AccountData, accountData);
    expect(index.connections(source)).toHaveLength(1);
    mx.emit(
      RoomEvent.Redaction,
      new MatrixEvent({ type: 'm.room.redaction', room_id: b.room_id, redacts: b.event_id }),
      notes
    );
    emit(b); // A stale page cannot resurrect the redacted half.
    expect(index.connections(source)).toEqual([]);
    emit({ ...b, event_id: '$newHalf' });
    expect(index.connections(source)).toHaveLength(1);
    notes.updateMyMembership(KnownMembership.Leave);
    mx.emit(RoomEvent.MyMembership, notes, KnownMembership.Leave, KnownMembership.Join);
    notes.updateMyMembership(KnownMembership.Join);
    expect(index.connections(source)).toEqual([]);
    emit({ ...b, event_id: '$rejoined' });
    expect(index.connections(source)).toHaveLength(1);
    stop();
    emit(a);
    emit(b);
    expect(index.connections(source)).toEqual([]);
    unsubscribe();
  });

  it('never takes a link from message content, fork metadata, state or a pending echo', () => {
    const { index } = setup();
    for (const raw of [a, b]) {
      index.record(new MatrixEvent({ ...raw, state_key: '' }));
      index.record(new MatrixEvent({ ...raw, event_id: '~pending' }));
      index.record(
        new MatrixEvent({
          ...raw,
          type: 'm.room.message',
          content: {
            msgtype: 'm.text',
            body: `https://matrix.to/#/${other.roomId}/${other.threadId}`,
            'io.mindroom.fork': { thread_id: other.threadId, event_id: other.threadId },
            ...raw.content,
          },
        })
      );
    }
    expect(index.connections(source)).toEqual([]);
  });
});

it('loads a cold local half and seeks its counterpart only in bounded recent marker pages', async () => {
  const { mx, work, index, addRoom } = setup();
  const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [a] });
  const messages = vi.spyOn(mx.http, 'authedRequest').mockImplementation(async (_method, path) => ({
    chunk: path.includes(encodeURIComponent(b.room_id)) ? [b] : [],
    end: 'more-history',
  }));
  for (let i = 0; i < 15; i += 1) addRoom(`!other${i}:example.org`);
  await discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);
  expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }]);
  expect(relations).toHaveBeenCalledOnce();
  expect(messages.mock.calls.length).toBeLessThanOrEqual(8);
  for (const [, path, query] of messages.mock.calls) {
    expect(path).toMatch(/\/messages$/);
    expect(query?.filter).toBe('{"types":["io.mindroom.thread.link"]}');
  }
});

it('does not search other rooms for an ordinary thread without markers', async () => {
  const { mx, work } = setup();
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const messages = vi.spyOn(mx.http, 'authedRequest');
  await discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);
  expect(messages).not.toHaveBeenCalled();
});

it('does not publish late history after the view closes or the room is left and rejoined', async () => {
  for (const leave of [false, true]) {
    const { mx, work, index } = setup();
    const stop = observeThreadLinks(mx);
    mx.emit(ClientEvent.Event, new MatrixEvent(b));
    const page = deferred<{ chunk: (typeof a)[] }>();
    vi.spyOn(mx, 'fetchRelations').mockReturnValue(page.promise);
    const controller = new AbortController();
    const loading = discoverThreadLinks(mx, work, source.threadId, controller.signal);
    if (leave) {
      work.updateMyMembership(KnownMembership.Leave);
      mx.emit(RoomEvent.MyMembership, work, KnownMembership.Leave, KnownMembership.Join);
      work.updateMyMembership(KnownMembership.Join);
    } else controller.abort();
    page.resolve({ chunk: [a] });
    await loading;
    expect(index.connections(source)).toEqual([]);
    stop();
  }
});
