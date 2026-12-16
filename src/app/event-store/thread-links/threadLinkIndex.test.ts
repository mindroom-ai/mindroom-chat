import {
  ClientEvent,
  createClient,
  EventType,
  KnownMembership,
  MatrixEvent,
  MemoryStore,
  Room,
  RoomEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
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

it('keeps readable encrypted markers in both history pages when another reference lacks a key', async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const { mx, work, notes, index } = setup();
  for (const room of [work, notes]) {
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: EventType.RoomEncryption,
        state_key: '',
        room_id: room.roomId,
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      }),
    ]);
  }
  const wire = (raw: typeof a, id = raw.event_id) => ({
    ...raw,
    event_id: id,
    type: EventType.RoomMessageEncrypted,
    content: { ciphertext: 'opaque', 'm.relates_to': raw.content['m.relates_to'] },
  });
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    const clear = [a, b].find((raw) => raw.event_id === event.getId());
    if (clear) event['setClearData']({ clearEvent: { type: clear.type, content: clear.content } });
  });
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [wire(a), wire(a, '$noLocalKey')] });
  vi.spyOn(mx.http, 'authedRequest').mockImplementation(async (_method, path) => ({
    chunk: path.includes(encodeURIComponent(b.room_id)) ? [wire(b), wire(b, '$noRemoteKey')] : [],
  }));

  const loading = discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(9_000);
  await loading;

  expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }]);
});

it('removes a detached history half when its author redacts it over sync', async () => {
  const member = (sender: string) => ({
    event_id: `$member-${sender}`,
    sender,
    type: EventType.RoomMember,
    state_key: sender,
    origin_server_ts: 1,
    content: { membership: KnownMembership.Join },
  });
  const visitor = '@visitor:elsewhere.org';
  const joined = {
    timeline: { events: [], limited: false },
    state: { events: [member(a.sender), member(visitor)] },
  };
  const redactions = deferred<Response>();
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: a.sender,
    store: new MemoryStore(),
    fetchFn: async (input) => {
      const url = new URL(String(input));
      const path = url.pathname;
      if (path.endsWith('/versions')) return json({ versions: ['v1.11'] });
      if (path.includes('/pushrules')) return json({ global: {} });
      if (path.endsWith('/filter')) return json({ filter_id: 'filter' });
      if (path.includes('/relations/')) return json({ chunk: [a] });
      if (path.endsWith('/messages')) {
        return json({ chunk: path.includes(encodeURIComponent(b.room_id)) ? [b] : [] });
      }
      if (!path.endsWith('/sync')) return json({});
      const since = url.searchParams.get('since');
      if (!since) {
        return json({
          next_batch: 'joined',
          rooms: { join: { [a.room_id]: joined, [b.room_id]: joined } },
        });
      }
      if (since === 'joined') return redactions.promise;
      return new Promise<Response>(() => {});
    },
  });
  const stop = observeThreadLinks(mx);
  onTestFinished(() => {
    stop();
    mx.stopClient();
  });
  await mx.startClient({ initialSyncLimit: 1 });
  await vi.waitFor(() =>
    expect(mx.getRoom(b.room_id)?.getMyMembership()).toBe(KnownMembership.Join)
  );
  const index = threadLinkIndex(mx);
  await discoverThreadLinks(
    mx,
    mx.getRoom(a.room_id)!,
    source.threadId,
    new AbortController().signal
  );
  expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }]);
  expect(mx.getRoom(b.room_id)?.findEventById(b.event_id)).toBeUndefined();

  const sdkRedaction = vi.fn();
  mx.on(RoomEvent.Redaction, sdkRedaction);
  const received = vi.fn();
  mx.on(ClientEvent.Event, (event) => {
    if (event.isRedaction()) received();
  });
  const redact = (eventId: string, target: string, sender: string) => ({
    event_id: eventId,
    sender,
    origin_server_ts: 2,
    type: EventType.RoomRedaction,
    redacts: target,
    content: {},
  });
  redactions.resolve(
    json({
      next_batch: 'redacted',
      rooms: {
        join: {
          [a.room_id]: { timeline: { events: [redact('$denied', a.event_id, visitor)] } },
          [b.room_id]: { timeline: { events: [redact('$deleted', b.event_id, b.sender)] } },
        },
      },
    })
  );
  await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(2));

  expect(sdkRedaction).not.toHaveBeenCalled();
  expect(index.connections(source)).toEqual([]);
  expect(index.unpairedIds(source)).toEqual(new Set([a.content.id]));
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
