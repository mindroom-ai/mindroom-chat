import {
  ClientEvent,
  createClient,
  Direction,
  EventType,
  KnownMembership,
  MatrixEvent,
  MatrixEventEvent,
  MemoryStore,
  RelationType,
  Room,
  RoomEvent,
  type IEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { SUPPRESS_PUSH_KEY } from '../../matrix/protocol/aiRun';
import { MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { deferred } from '../../threads/open/test-utils/deferred';
import { readThreadLinkRoot, resolveThreadLinks } from './threadLinkHistory';
import fixture from '../../matrix/protocol/__fixtures__/thread-links-v2.json';
import { observeThreadLinks, threadLinkIndex } from './threadLinkIndex';

const a = { ...fixture.manualHalves[0]!, origin_server_ts: 1, unsigned: {} };
const b = { ...fixture.manualHalves[1]!, origin_server_ts: 1, unsigned: {} };
const source = { roomId: a.room_id, threadId: a.content['m.relates_to'].event_id };
const other = { roomId: b.room_id, threadId: b.content['m.relates_to'].event_id };
const visit = (mx: MatrixClient, room: Room) =>
  resolveThreadLinks(mx, room, source.threadId, new AbortController().signal);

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
  it.each(Object.entries(fixture.unpaired))('leaves %s markers unpaired', (_case, markers) => {
    const { index } = setup();
    for (const marker of markers) index.record(new MatrixEvent(marker));
    expect(index.connections(source)).toEqual([]);
    expect(index.connections(other)).toEqual([]);
  });

  it('rejects a self-link before retaining any peer candidate', () => {
    const { index } = setup();
    index.record(new MatrixEvent(fixture.rejected.selfLink));
    expect(index.peerCandidates(source)).toEqual([]);
  });

  it('matches exact peer sets locally, without consulting unrelated endpoints', () => {
    const { index } = setup();
    index.record(new MatrixEvent(a));
    index.record(new MatrixEvent({ ...a, event_id: '$copy' }));
    index.record(new MatrixEvent(b));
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
    expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }]);
    expect(index.connections(other)).toEqual([{ other: source, ids: [a.content.id] }]);
  });

  it('deduplicates and sorts joined peers, excluding ignored and locally canceled markers', () => {
    const { mx, index, addRoom } = setup();
    const extra = addRoom('!extra:example.org');
    const left = addRoom('!left:example.org');
    left.updateMyMembership(KnownMembership.Leave);
    const marker = (eventId: string, roomId: string, threadId: string, sender = a.sender) =>
      new MatrixEvent({
        ...a,
        event_id: eventId,
        sender,
        content: { ...a.content, peer_room_id: roomId, peer_thread_id: threadId },
      });
    index.record(new MatrixEvent(a));
    index.record(marker('$copy', other.roomId, other.threadId));
    index.record(marker('$extra', extra.roomId, '$extra'));
    index.record(marker('$left', left.roomId, '$left'));
    index.record(marker('$unknown', '!unknown:example.org', '$unknown'));
    index.record(marker('$ignored', extra.roomId, '$ignored', '@ignored:example.org'));
    vi.spyOn(mx, 'isUserIgnored').mockImplementation((sender) => sender === '@ignored:example.org');
    expect(index.peerCandidates(source)).toEqual([
      { roomId: extra.roomId, threadId: '$extra' },
      other,
    ]);
    index.record(
      new MatrixEvent({
        ...fixture.unlink,
        room_id: a.room_id,
        content: { ...fixture.unlink.content, 'm.relates_to': a.content['m.relates_to'] },
      })
    );
    expect(index.peerCandidates(source)).toEqual([]);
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
    index.redact(other.roomId, fixture.unlink.event_id);
    expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }]);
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

it.each([false, true])(
  'resolves a cold peer via exact relations roots (same room: %s)',
  async (sameRoom) => {
    const { mx, work, index, addRoom } = setup();
    const peer = sameRoom ? { ...other, roomId: source.roomId } : other;
    addRoom('!unrelated:example.org');
    const requests = vi
      .spyOn(mx.http, 'authedRequest')
      .mockImplementation(async (_method, path) => {
        const localPath = `/rooms/${encodeURIComponent(source.roomId)}/relations/${encodeURIComponent(source.threadId)}`;
        return path.startsWith(localPath)
          ? {
              chunk: [{ ...a, content: { ...a.content, peer_room_id: peer.roomId } }],
              next_batch: 'ignored-in-clear',
            }
          : { chunk: [{ ...b, room_id: peer.roomId }], next_batch: 'ignored-in-clear' };
      });

    await visit(mx, work);

    const paths = requests.mock.calls.map(([, path]) => path);
    expect(paths.some((path) => path.includes('/messages'))).toBe(false);
    expect(paths).toEqual(
      [source, peer].map(
        ({ roomId, threadId }) =>
          `/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(threadId)}/m.reference/${MINDROOM_THREAD_LINK}?dir=b&limit=100`
      )
    );
    expect(index.connections(source)).toEqual([{ other: peer, ids: [a.content.id] }]);
  }
);

it('caps relations fanout at six peers and aborts outstanding reads at the shared deadline', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { mx, work } = setup();
  const peers = Array.from({ length: 8 }, (_, i) => ({
    ...a,
    event_id: `$half${i}`,
    content: { ...a.content, peer_thread_id: `$peer${i}`, id: String(i).repeat(64) },
  }));
  const page = deferred<{ chunk: IEvent[] }>();
  const relations = vi
    .spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce({ chunk: peers })
    .mockReturnValueOnce(page.promise)
    .mockImplementation(() => new Promise(() => {}));
  const loading = visit(mx, work);
  await vi.advanceTimersByTimeAsync(0);
  expect(relations).toHaveBeenCalledTimes(7);
  page.resolve({ chunk: [] });
  await vi.advanceTimersByTimeAsync(0);
  expect(relations).toHaveBeenCalledTimes(8);
  await vi.advanceTimersByTimeAsync(9_000);
  await loading;
  expect(relations).toHaveBeenCalledTimes(8);
  expect(relations.mock.calls.slice(2).every(([, , , , opts]) => opts?.abortSignal?.aborted)).toBe(
    true
  );
});

it('invalidates an empty peer room only while its root read is in flight', async () => {
  const { mx, work, notes, index } = setup();
  onTestFinished(observeThreadLinks(mx));
  const page = deferred<{ chunk: IEvent[] }>();
  const relations = vi
    .spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce({ chunk: [a] })
    .mockReturnValueOnce(page.promise);
  const reset = () => {
    notes.resetLiveTimeline('gap', null);
    mx.emit(RoomEvent.TimelineReset, notes, notes.getUnfilteredTimelineSet(), true);
  };

  const loading = visit(mx, work);
  await vi.waitFor(() => expect(relations).toHaveBeenCalledTimes(2));
  const gap = index.getGapRevision();
  reset();
  expect(index.getGapRevision()).toBe(gap + 1);
  page.resolve({ chunk: [b] });
  await loading;
  expect(index.connections(source)).toEqual([]);
  reset();
  expect(index.getGapRevision()).toBe(gap + 1);
});

it('aborts the peer read when its room is forgotten', async () => {
  const { mx, work, notes, index } = setup();
  onTestFinished(observeThreadLinks(mx));
  const page = deferred<{ chunk: IEvent[] }>();
  const relations = vi
    .spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce({ chunk: [a] })
    .mockReturnValueOnce(page.promise);
  const loading = visit(mx, work);
  await vi.waitFor(() => expect(relations).toHaveBeenCalledTimes(2));
  mx.emit(ClientEvent.DeleteRoom, notes.roomId);
  expect(relations.mock.calls[1]?.[4]?.abortSignal?.aborted).toBe(true);
  page.resolve({ chunk: [b] });
  await loading;
  expect(index.connections(source)).toEqual([]);
});

it('paginates encrypted relations up to three pages per root despite unreadable references', async () => {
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
  const relations = vi
    .spyOn(mx, 'fetchRelations')
    .mockImplementation(async (roomId, _root, _kind, _type, opts) => {
      const half = roomId === a.room_id ? a : b;
      if (!opts?.from) return { chunk: [wire(half, '$noKey')], next_batch: 'second' };
      if (opts.from === 'second') return { chunk: [], next_batch: 'third' };
      return { chunk: [wire(half)], next_batch: 'fourth' };
    });

  const loading = visit(mx, work);
  await vi.advanceTimersByTimeAsync(4_000);
  await loading;

  expect(index.connections(source)).toEqual([{ other, ids: [a.content.id] }]);
  expect(relations.mock.calls).toEqual(
    [source, other].flatMap(({ roomId, threadId }) =>
      [undefined, 'second', 'third'].map((from) => [
        roomId,
        threadId,
        RelationType.Reference,
        null,
        expect.objectContaining({ dir: Direction.Backward, limit: 100, ...(from && { from }) }),
      ])
    )
  );
});

it('honors a sync redaction of a first-page marker while encrypted relations still paginate', async () => {
  const { mx, work, index } = setup();
  onTestFinished(observeThreadLinks(mx));
  index.record(new MatrixEvent(b));
  work.currentState.setStateEvents([
    new MatrixEvent({
      type: EventType.RoomEncryption,
      state_key: '',
      room_id: work.roomId,
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    }),
  ]);
  const wire = {
    ...a,
    type: EventType.RoomMessageEncrypted,
    content: { ciphertext: 'opaque', 'm.relates_to': a.content['m.relates_to'] },
  };
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    event['setClearData']({ clearEvent: { type: a.type, content: a.content } });
  });
  const page = deferred<{ chunk: IEvent[] }>();
  onTestFinished(() => page.resolve({ chunk: [] }));
  const relations = vi
    .spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce({ chunk: [wire], next_batch: 'second' })
    .mockReturnValueOnce(page.promise);

  const loading = readThreadLinkRoot(mx, work, source.threadId);
  await vi.waitFor(() => expect(relations).toHaveBeenCalledTimes(2));
  const before = index.connections(source);
  mx.emit(
    ClientEvent.Event,
    new MatrixEvent({
      type: EventType.RoomRedaction,
      room_id: a.room_id,
      sender: a.sender,
      event_id: '$redact-first-page',
      redacts: a.event_id,
      content: {},
    })
  );
  const after = index.connections(source);
  page.resolve({ chunk: [] });
  await loading;

  expect(index.connections(source)).toEqual([]);
  expect(before).toEqual([{ other, ids: [a.content.id] }]);
  expect(after).toEqual([]);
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
  const counterpart = `/rooms/${encodeURIComponent(b.room_id)}/relations/${encodeURIComponent(other.threadId)}/`;
  const lookups: string[] = [];
  let recent: IEvent[] = [b];
  const mx = syncClient((url) => {
    const path = url.pathname;
    if (path.includes('/relations/')) {
      lookups.push(path);
      return json({ chunk: path.includes(counterpart) ? recent : [a] });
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
  await visit(mx, work);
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
  expect(roomSignal.aborted).toBe(false);
  lookups.length = 0;

  await visit(mx, work);

  expect(lookups.some((path) => path.includes(counterpart))).toBe(true);
  expect(index.connections(source)).toEqual([]);

  // Following another gap, the server withholds the previously observed unlink.
  mx.store.storeAccountDataEvents([
    new MatrixEvent({
      type: EventType.IgnoredUserList,
      content: { ignored_users: { [fixture.unlink.sender]: {} } },
    }),
  ]);
  recent = [b];
  notes.resetLiveTimeline('after-ignore', null);
  await visit(mx, work);
  expect(index.connections(source)).toEqual([]);
});

it('removes a detached history half when its author redacts it over sync', async () => {
  const visitor = '@visitor:elsewhere.org';
  const redactions = deferred<Response>();
  const initial = joined([], [a.sender, visitor]);
  const mx = syncClient((url) => {
    const path = url.pathname;
    if (path.includes('/relations/')) {
      return json({ chunk: path.includes(encodeURIComponent(b.room_id)) ? [b] : [a] });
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
  await resolveThreadLinks(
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
  await resolveThreadLinks(mx, work, source.threadId, new AbortController().signal);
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
    const loading = resolveThreadLinks(mx, work, source.threadId, controller.signal);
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
