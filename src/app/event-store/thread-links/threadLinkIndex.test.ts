import {
  ClientEvent,
  createClient,
  EventType,
  KnownMembership,
  MatrixEvent,
  MatrixEventEvent,
  MemoryStore,
  Room,
  RoomEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { SUPPRESS_PUSH_KEY } from '../../matrix/protocol/aiRun';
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
const sameRoomPeer = { ...b, room_id: a.room_id, event_id: '$sameRoomPeer' };
const messagesPath = (room: Room) => `/rooms/${encodeURIComponent(room.roomId)}/messages`;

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

const member = (sender: string) => ({
  event_id: `$member-${sender}`,
  sender,
  type: EventType.RoomMember,
  state_key: sender,
  origin_server_ts: 1,
  content: { membership: KnownMembership.Join },
});

const joined = (events: IEvent[] = [], members = [a.sender]) => ({
  summary: { 'm.heroes': [] },
  timeline: { events, prev_batch: null, limited: false },
  state: { events: members.map(member) },
  ephemeral: { events: [] },
  account_data: { events: [] },
  unread_notifications: {},
});

const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

const waitForSync = () => new Promise<Response>(() => {});

function syncClient(respond: (url: URL) => Response | Promise<Response>) {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: a.sender,
    store: new MemoryStore(),
    fetchFn: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/versions')) return json({ versions: ['v1.11'] });
      if (url.pathname.includes('/pushrules')) return json({ global: {} });
      if (url.pathname.endsWith('/filter')) return json({ filter_id: 'filter' });
      return respond(url);
    },
  });
  const stop = observeThreadLinks(mx);
  onTestFinished(() => {
    stop();
    mx.stopClient();
  });
  return mx;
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

  it('does not restore a pair when its unlink author is ignored', () => {
    const { mx, index } = setup();
    for (const half of [a, b]) index.record(new MatrixEvent(half));
    const unlinkAuthor = '@bob:example.org';
    expect(index.connections(source)).toHaveLength(1);
    index.record(new MatrixEvent({ ...fixture.unlink, sender: unlinkAuthor }));
    expect(index.connections(source)).toEqual([]);
    vi.spyOn(mx, 'isUserIgnored').mockImplementation((sender) => sender === unlinkAuthor);
    expect(index.connections(source)).toEqual([]);
    expect(index.connections(other)).toEqual([]);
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

it('resolves a same-room peer without scanning any other joined room', async () => {
  const { mx, work, index } = setup();
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [a] });
  const messages = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [sameRoomPeer] });

  await discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);

  expect(index.connections(source)).toEqual([
    { other: endpoint(sameRoomPeer), ids: [a.content.id] },
  ]);
  expect(messages.mock.calls.map(([, path]) => path)).toEqual([messagesPath(work)]);
});

it('finishes the local page before searching a bounded set of recent rooms for a missing peer', async () => {
  const { mx, work, notes, index, addRoom } = setup();
  const localId = 'b'.repeat(64);
  const localHalf = { ...a, event_id: '$localHalf', content: { ...a.content, id: localId } };
  const localPeer = { ...sameRoomPeer, content: { ...b.content, id: localId } };
  const localPage = deferred<{ chunk: IEvent[] }>();
  const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [a, localHalf] });
  const messages = vi
    .spyOn(mx.http, 'authedRequest')
    .mockImplementation(async (_method, path) =>
      path === messagesPath(work)
        ? localPage.promise
        : { chunk: path === messagesPath(notes) ? [b] : [], end: 'more-history' }
    );
  for (let i = 0; i < 15; i += 1) addRoom(`!other${i}:example.org`);

  const loading = discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);
  await vi.waitFor(() => expect(messages).toHaveBeenCalled());
  expect(messages.mock.calls.map(([, path]) => path)).toEqual([messagesPath(work)]);
  localPage.resolve({ chunk: [localPeer] });
  await loading;

  expect(index.connections(source)).toEqual([
    { other, ids: [a.content.id] },
    { other: endpoint(localPeer), ids: [localId] },
  ]);
  expect(relations).toHaveBeenCalledOnce();
  expect(messages).toHaveBeenCalledTimes(8);
  for (const [, path, query] of messages.mock.calls) {
    expect(path).toMatch(/\/messages$/);
    expect(query?.filter).toBe('{"types":["io.mindroom.thread.link"]}');
  }
});

it.each([
  ['rejecting', 0],
  ['slow', 0],
  ['slow', 5_000],
] as const)(
  'finds a cross-room peer despite a %s local page after a %i ms root read',
  async (local, rootDelay) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { mx, work, index } = setup();
    vi.spyOn(mx, 'fetchRelations').mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ chunk: [a] }), rootDelay);
        })
    );
    const messages = vi
      .spyOn(mx.http, 'authedRequest')
      .mockImplementation(async (_method, path) => {
        if (path === messagesPath(work)) {
          if (local === 'rejecting') throw new Error('Local history unavailable');
          return new Promise(() => {}); // Ignore abort to exercise the discovery deadline itself.
        }
        return new Promise((resolve) => {
          setTimeout(() => resolve({ chunk: [b] }), 1_000);
        });
      });

    const loading = discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(8_999);
    if (local === 'slow') expect(messages.mock.calls[0]?.[4]?.abortSignal?.aborted).toBe(true);
    expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }]);
    await loading;
  }
);

it('invalidates an empty remote room only while a marker scan is in flight', async () => {
  const { mx, work, notes, index, addRoom } = setup();
  onTestFinished(observeThreadLinks(mx));
  const empty = addRoom('!empty:example.org');
  const page = deferred<{ chunk: IEvent[] }>();
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [a] });
  const messages = vi
    .spyOn(mx.http, 'authedRequest')
    .mockImplementation(async (_method, path) =>
      path === messagesPath(empty)
        ? page.promise
        : { chunk: path === messagesPath(notes) ? [b] : [] }
    );
  const reset = (room: Room) => {
    room.resetLiveTimeline('gap', null);
    mx.emit(RoomEvent.TimelineReset, room, room.getUnfilteredTimelineSet(), true);
  };

  const loading = discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);
  await vi.waitFor(() =>
    expect(messages.mock.calls.some(([, path]) => path === messagesPath(empty))).toBe(true)
  );
  const gap = index.getGapRevision();
  reset(empty);
  expect(index.getGapRevision()).toBe(gap + 1);
  page.resolve({ chunk: [] });
  await loading;

  reset(empty);
  expect(index.getGapRevision()).toBe(gap + 1);
  expect(index.connections(source)).toHaveLength(1);
  reset(notes);
  expect(index.getGapRevision()).toBe(gap + 2);
  expect(index.connections(source)).toEqual([]);
});

it('aborts the remote page when its room is forgotten', async () => {
  const { mx, work, notes, index } = setup();
  onTestFinished(observeThreadLinks(mx));
  const page = deferred<{ chunk: IEvent[] }>();
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [a] });
  const messages = vi
    .spyOn(mx.http, 'authedRequest')
    .mockImplementation(async (_method, path) =>
      path === messagesPath(notes) ? page.promise : { chunk: [] }
    );
  const loading = discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);
  await vi.waitFor(() => expect(messages).toHaveBeenCalledTimes(2));
  const request = messages.mock.calls[1]?.[4]?.abortSignal;

  mx.emit(ClientEvent.DeleteRoom, notes.roomId);
  expect(request?.aborted).toBe(true);
  page.resolve({ chunk: [b] });
  await loading;
  expect(index.connections(source)).toEqual([]);
});

it('keeps an unlink for an already paired ID while looking for another counterpart', async () => {
  const { mx, work, index } = setup();
  for (const raw of [a, b]) index.record(new MatrixEvent(raw));
  expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }]);

  const id = 'b'.repeat(64);
  const nextHalf = (raw: typeof a) => ({
    ...raw,
    event_id: `${raw.event_id}Again`,
    content: { ...raw.content, id },
  });
  const ignore = vi
    .spyOn(mx, 'isUserIgnored')
    .mockImplementation((user) => user === fixture.unlink.sender);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [a, nextHalf(a)] });
  vi.spyOn(mx.http, 'authedRequest').mockImplementation(async (_method, path) => ({
    chunk: path.includes(encodeURIComponent(b.room_id)) ? [fixture.unlink, nextHalf(b)] : [],
  }));

  await discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);
  ignore.mockReturnValue(false);
  expect(index.connections(source)).toEqual([{ other, ids: [id] }]);
});

it('keeps readable encrypted markers in both history pages when another reference lacks a key', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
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

it('decrypts a quiet cached-sync marker even without its root or a timeline placement', async () => {
  const mx = syncClient(() => waitForSync());
  const content = { ciphertext: 'opaque', 'm.relates_to': b.content['m.relates_to'] };
  const encrypted = {
    ...b,
    type: EventType.RoomMessageEncrypted,
    content: { ...content, [SUPPRESS_PUSH_KEY]: true },
  };
  vi.spyOn(mx.store, 'getSavedSync').mockResolvedValue({
    nextBatch: 'cached',
    accountData: [],
    roomsData: {
      invite: {},
      knock: {},
      leave: {},
      join: {
        [a.room_id]: joined([a]),
        [b.room_id]: joined([{ ...encrypted, event_id: '$ordinaryReference', content }, encrypted]),
      },
    },
  });
  // SDK poll aggregation awaits encrypted events in order. An earlier missing key can stall it.
  const missingKey = deferred<void>();
  onTestFinished(() => missingKey.resolve());
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (event.getId() === '$ordinaryReference') return missingKey.promise;
    if (event.getId() !== b.event_id) return;
    event['setClearData']({ clearEvent: { type: b.type, content: b.content } });
    event.emit(MatrixEventEvent.Decrypted, event);
  });

  await mx.startClient({ initialSyncLimit: 1, threadSupport: true });

  const index = threadLinkIndex(mx);
  await vi.waitFor(() =>
    expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }])
  );
  const room = mx.getRoom(b.room_id)!;
  expect(room.findEventById(other.threadId)).toBeUndefined();
  expect(room.getLiveTimeline().getEvents()).toEqual([]);
  expect(decrypt.mock.calls.map(([event]) => event.getId())).toEqual([
    '$ordinaryReference',
    b.event_id,
  ]);
});

it('rechecks the counterpart across gaps without forgetting an observed unlink', async () => {
  const gap = deferred<Response>();
  const encrypted = {
    ...b,
    type: EventType.RoomMessageEncrypted,
    content: {
      ciphertext: 'opaque',
      [SUPPRESS_PUSH_KEY]: true,
      'm.relates_to': b.content['m.relates_to'],
    },
  };
  const counterpart = `/rooms/${encodeURIComponent(b.room_id)}/messages`;
  const lookups: string[] = [];
  let recent: IEvent[] = [b];
  const mx = syncClient((url) => {
    const path = url.pathname;
    if (path.includes('/relations/')) return json({ chunk: [a] });
    if (path.endsWith('/messages')) {
      lookups.push(path);
      return json({ chunk: path.endsWith(counterpart) ? recent : [] });
    }
    if (!path.endsWith('/sync')) return json({});
    const since = url.searchParams.get('since');
    if (!since) {
      return json({
        next_batch: 'joined',
        rooms: { join: { [a.room_id]: joined(), [b.room_id]: joined([encrypted]) } },
      });
    }
    return since === 'joined' ? gap.promise : waitForSync();
  });

  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
  await mx.startClient({ initialSyncLimit: 1 });
  const pending = await vi.waitFor(() => {
    const event = decrypt.mock.calls.find(([event]) => event.getId() === b.event_id)?.[0];
    expect(event).toBeDefined();
    return event!;
  });
  const index = threadLinkIndex(mx);
  const work = mx.getRoom(a.room_id)!;
  const notes = mx.getRoom(b.room_id)!;
  const visit = () => discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);
  await visit();
  expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }]);
  const previous = notes.getLiveTimeline();
  const roomSignal = index.roomSignal(notes.roomId);
  recent = [{ ...b, ...fixture.unlink, origin_server_ts: 2 }, b];
  const newest = {
    ...b,
    type: EventType.RoomMessage,
    event_id: '$newest',
    origin_server_ts: 3,
    content: { msgtype: 'm.text', body: 'After the gap' },
  };
  gap.resolve(
    json({
      next_batch: 'resumed',
      rooms: {
        join: {
          [notes.roomId]: {
            timeline: { events: [newest], prev_batch: 'after-the-unlink', limited: true },
          },
        },
      },
    })
  );
  await vi.waitFor(() => expect(notes.getLiveTimeline()).not.toBe(previous));
  expect(index.connections(source)).toEqual([]);
  pending['setClearData']({ clearEvent: { type: b.type, content: b.content } });
  pending.emit(MatrixEventEvent.Decrypted, pending);
  expect(index.connections(source)).toEqual([]);
  expect(index.unpairedIds(source)).toEqual(new Set([a.content.id]));
  expect(roomSignal.aborted).toBe(false);
  lookups.length = 0;

  await visit();

  expect(lookups.some((path) => path.endsWith(counterpart))).toBe(true);
  expect(index.connections(source)).toEqual([]);
  expect(index.unpairedIds(source).size).toBe(0);

  // Following another gap, the server withholds the previously observed unlink.
  mx.store.storeAccountDataEvents([
    new MatrixEvent({
      type: EventType.IgnoredUserList,
      content: { ignored_users: { [fixture.unlink.sender]: {} } },
    }),
  ]);
  recent = [b];
  notes.resetLiveTimeline('after-ignore', null);
  await visit();
  expect(index.connections(source)).toEqual([]);
});

it('removes a detached history half when its author redacts it over sync', async () => {
  const visitor = '@visitor:elsewhere.org';
  const redactions = deferred<Response>();
  const initial = joined([], [a.sender, visitor]);
  const mx = syncClient((url) => {
    const path = url.pathname;
    if (path.includes('/relations/')) return json({ chunk: [a] });
    if (path.endsWith('/messages')) {
      return json({ chunk: path.includes(encodeURIComponent(b.room_id)) ? [b] : [] });
    }
    if (!path.endsWith('/sync')) return json({});
    const since = url.searchParams.get('since');
    if (!since) {
      return json({
        next_batch: 'joined',
        rooms: { join: { [a.room_id]: initial, [b.room_id]: initial } },
      });
    }
    return since === 'joined' ? redactions.promise : waitForSync();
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

it('honors a content-only redaction of an SDK-held marker only from an authorized sender', async () => {
  const { mx, notes, index } = setup();
  onTestFinished(observeThreadLinks(mx));
  const target = new MatrixEvent(b);
  await notes.addLiveEvents([target], { addToState: false });
  expect(notes.findEventById(b.event_id)).toBe(target);
  mx.emit(ClientEvent.Event, new MatrixEvent(a));
  mx.emit(ClientEvent.Event, target);
  expect(index.connections(source)).toHaveLength(1);

  const receiveRedaction = async (id: string, sender: string) => {
    const event = new MatrixEvent({
      event_id: id,
      room_id: b.room_id,
      origin_server_ts: 2,
      type: EventType.RoomRedaction,
      sender,
      content: { redacts: b.event_id },
    });
    await notes.addLiveEvents([event], { addToState: false });
    mx.emit(ClientEvent.Event, event);
  };
  await receiveRedaction('$denied', '@visitor:elsewhere.org');
  expect(index.connections(source)).toHaveLength(1);
  await receiveRedaction('$deleted', b.sender);
  expect(index.connections(source)).toEqual([]);
});

it('does not search other rooms for an ordinary thread without markers', async () => {
  const { mx, work, index } = setup();
  onTestFinished(observeThreadLinks(mx));
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const messages = vi.spyOn(mx.http, 'authedRequest');
  await discoverThreadLinks(mx, work, source.threadId, new AbortController().signal);
  expect(messages).not.toHaveBeenCalled();
  const gap = index.getGapRevision();
  mx.emit(RoomEvent.TimelineReset, work, work.getUnfilteredTimelineSet(), true);
  expect(index.getGapRevision()).toBe(gap + 1);
});

it.each(['view closes', 'room is left and rejoined', 'room timeline resets'])(
  'does not publish late history after the %s',
  async (interruption) => {
    const { mx, work, index } = setup();
    const stop = observeThreadLinks(mx);
    mx.emit(ClientEvent.Event, new MatrixEvent(b));
    const page = deferred<{ chunk: (typeof a)[] }>();
    vi.spyOn(mx, 'fetchRelations').mockReturnValue(page.promise);
    const controller = new AbortController();
    const loading = discoverThreadLinks(mx, work, source.threadId, controller.signal);
    if (interruption === 'room is left and rejoined') {
      work.updateMyMembership(KnownMembership.Leave);
      mx.emit(RoomEvent.MyMembership, work, KnownMembership.Leave, KnownMembership.Join);
      work.updateMyMembership(KnownMembership.Join);
    } else if (interruption === 'room timeline resets') {
      work.resetLiveTimeline('gap', null);
    } else controller.abort();
    page.resolve({ chunk: [a] });
    await loading;
    expect(index.connections(source)).toEqual([]);
    stop();
  }
);
