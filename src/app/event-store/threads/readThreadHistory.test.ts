import 'fake-indexeddb/auto';
import {
  createClient,
  EventType,
  HTTPError,
  KnownMembership,
  MatrixError,
  MatrixEvent,
  RelationType,
  Room,
  type IEvent,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { loadThreadForkPrefix } from '../../threads/fork/loadThreadForkPrefix';
import { loadThreadCachedSnapshot, saveThreadEventsToCache } from '../cache/eventRepository';
import { createBackfillScheduler } from '../engine/backfillScheduler';
import { loadForkHopHistory, readThreadHistory, type ThreadHistory } from './readThreadHistory';
import { summarizeThreadConversationCost } from './threadConversationCost';
import { threadForkContent } from './threadFork';

const THREAD_ID = '$root';
const PARENT_ROOM_ID = '!parent:example.org';
const VIEWER = '@viewer:example.org';
const AGENT = '@mindroom_agent:example.org';
const run = (usd: number) => ({ 'io.mindroom.ai_run': { version: 1, cost: { usd } } });
const raw = (eventId: string, ts: number, content: IEvent['content'] = {}): IEvent => ({
  event_id: eventId,
  room_id: PARENT_ROOM_ID,
  origin_server_ts: ts,
  type: EventType.RoomMessage,
  sender: AGENT,
  unsigned: {},
  content: { msgtype: 'm.text', body: eventId, ...content },
});
const reply = (id: string, ts: number, cost?: number) =>
  raw(id, ts, {
    'm.relates_to': { rel_type: RelationType.Thread, event_id: THREAD_ID },
    ...(cost === undefined ? {} : run(cost)),
  });
const edit = (id: string, ts: number, cost?: number) =>
  raw(id, ts, {
    'm.relates_to': { rel_type: RelationType.Replace, event_id: '$one' },
    'm.new_content': { msgtype: 'm.text', body: id, ...(cost === undefined ? {} : run(cost)) },
  });

const fixture = (sessionId: string) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
  const room = new Room(PARENT_ROOM_ID, mx, VIEWER);
  const root = raw(THREAD_ID, 1);
  vi.spyOn(room, 'findEventById').mockImplementation((id) =>
    id === THREAD_ID ? new MatrixEvent(root) : undefined
  );
  const fetch = vi.spyOn(mx, 'fetchRelations');
  const sources = {
    mx,
    room,
    sessionId,
    isCurrent: () => true,
    scheduler: createBackfillScheduler(),
  };
  const save = (events: IEvent[], beforeToken: string | null) =>
    saveThreadEventsToCache(
      sessionId,
      room.roomId,
      THREAD_ID,
      events,
      root,
      beforeToken,
      true,
      beforeToken === null,
      events.length,
      beforeToken === null
    );
  return { sources, fetch, save };
};

const cost = (history: ThreadHistory) =>
  summarizeThreadConversationCost(history.events, {
    historyComplete: history.complete,
    isTrustedSender: (sender) => sender === AGENT,
    getEdits: (row) => history.edits.filter((edit) => edit.getRelation()?.event_id === row.getId()),
  });

it('verifies a reply-complete legacy cache and reports a lower bound without nested edits', async () => {
  const { sources, fetch, save } = fixture('compacted-history');
  const one = reply('$one', 2);
  const two = reply('$two', 5, 2);
  const finish = edit('$finish', 3, 1);
  const correction = edit('$correction', 4);
  const compacted = { ...one, unsigned: { 'm.relations': { 'm.replace': correction } } };
  await save([compacted, two], null);
  const snapshot = await loadThreadCachedSnapshot({
    sessionId: sources.sessionId,
    roomId: sources.room.roomId,
    threadId: THREAD_ID,
    mapEvent: (event) => new MatrixEvent(event),
    limit: 10,
    maxPages: 1,
  });
  expect(snapshot).toMatchObject({ beforeToken: null, snapshotComplete: true });
  const bounded = await readThreadHistory(sources, THREAD_ID, { forkPointId: '$two' });
  expect(bounded.events.map((event) => event.getId())).toEqual([THREAD_ID, '$one', '$two']);
  expect(fetch).not.toHaveBeenCalled();

  const exact = { ...sources, drainToStart: true };
  const offline = await readThreadHistory({ ...exact, scheduler: undefined }, THREAD_ID);
  expect(cost(offline)).toMatchObject({ complete: false, replies: [{ eventId: '$two', usd: 2 }] });
  expect(fetch).not.toHaveBeenCalled();

  fetch.mockRejectedValueOnce(new HTTPError('unavailable upstream', 503));
  const transient = await readThreadHistory(exact, THREAD_ID);
  expect(cost(transient)).toEqual(cost(offline));

  fetch.mockResolvedValueOnce({ chunk: [compacted, two] });
  const shallow = await readThreadHistory(exact, THREAD_ID);
  expect(cost(shallow)).toEqual(cost(offline));

  const nested = { chunk: [one, finish, correction, two], recursion_depth: 1 };
  fetch.mockResolvedValueOnce(nested);
  const verified = await readThreadHistory(exact, THREAD_ID);
  expect(cost(verified)?.complete).toBe(true);
  expect(cost(verified)?.byEventId.get('$two')?.usd).toBe(3);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('does not borrow cost from a stale standalone finish redacted only by ID', async () => {
  const { sources, fetch } = fixture('redacted-finish');
  sources.room.redactedBundledEdits.add('$finish');
  const nested = {
    chunk: [reply('$one', 2), edit('$finish', 3, 1), edit('$correction', 4), reply('$two', 5, 2)],
    recursion_depth: 1,
  };
  fetch.mockResolvedValueOnce(nested);
  const result = await readThreadHistory({ ...sources, drainToStart: true }, THREAD_ID);
  expect(result.edits.map((event) => event.getId())).toEqual(['$correction']);
  expect(cost(result)).toMatchObject({ complete: true, replies: [{ eventId: '$two', usd: 2 }] });
});

it.each([
  [0, new MatrixError({ errcode: 'M_FORBIDDEN' })],
  [1, new MatrixError({ errcode: 'M_FORBIDDEN' })],
  [1, new HTTPError('not found', 404)],
] as const)(
  'drops a locally joined cached fork parent when bounded page %i is denied: %s',
  async (page, error) => {
    const { sources, fetch, save } = fixture(`denied-fork-${page}-${error.name}`);
    const { mx, room } = sources;
    room.updateMyMembership(KnownMembership.Join);
    vi.spyOn(mx, 'getRoom').mockReturnValue(room);
    const childRoom = new Room('!child:example.org', mx, VIEWER);
    const link = { roomId: room.roomId, threadId: THREAD_ID, eventId: '$one' };
    const fork = new MatrixEvent({
      ...raw('$fork', 10, threadForkContent(link)),
      room_id: childRoom.roomId,
    });
    const cached = reply('$one', 2, 1);
    await save([cached], 'partial');
    const read = (roomId: string, threadId: string, forkPointId: string) =>
      loadForkHopHistory({ ...sources, room: childRoom }, roomId, threadId, forkPointId);

    // Ensure the cache really would supply the whole displayed prefix on a transient failure.
    fetch.mockRejectedValueOnce(new HTTPError('unavailable upstream', 503));
    const fallback = await loadThreadForkPrefix({ loadThreadEvents: read }, fork);
    expect(fallback.events.map((event) => event.getId())).toEqual([THREAD_ID, '$one']);

    if (page === 1) fetch.mockResolvedValueOnce({ chunk: [cached], next_batch: 'older' });
    fetch.mockRejectedValueOnce(error);
    const loadThreadEvents = vi.fn(read);
    const prefix = await loadThreadForkPrefix({ loadThreadEvents }, fork);
    expect(await loadThreadEvents.mock.results[0]?.value).toEqual({
      events: [],
      edits: [],
      complete: false,
      unavailable: true,
    });
    expect(prefix).toMatchObject({ events: [], complete: false, unavailable: true });
    expect(fetch).toHaveBeenCalledTimes(page + 2);
  }
);

it('aborts a pending relations page and frees its slot for another reader of the same thread', async () => {
  const { sources, fetch } = fixture('owned-drain');
  const scheduler = createBackfillScheduler({ maxConcurrent: 1 });
  const closing = new AbortController();
  const staying = new AbortController();
  const exact = { ...sources, sessionId: undefined, scheduler, drainToStart: true };
  let requestSignal: AbortSignal | undefined;
  fetch
    .mockImplementationOnce(
      (_room, _thread, _relation, _type, options) =>
        new Promise((_resolve, reject: (reason: unknown) => void) => {
          requestSignal = options?.abortSignal;
          requestSignal?.addEventListener('abort', () => reject(requestSignal?.reason), {
            once: true,
          });
        })
    )
    .mockResolvedValueOnce({ chunk: [reply('$two', 2, 2)] });

  const first = readThreadHistory({ ...exact, signal: closing.signal }, THREAD_ID);
  await vi.waitFor(() => expect(requestSignal).toBeDefined());
  const second = readThreadHistory({ ...exact, signal: staying.signal }, THREAD_ID);
  expect(scheduler.pendingJobs()).toHaveLength(2);
  closing.abort();

  expect(await first).toEqual({ events: [], edits: [], complete: false });
  expect(requestSignal?.aborted).toBe(true);
  expect(cost(await second)?.byEventId.get('$two')?.usd).toBe(2);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(scheduler.pendingJobs()).toEqual([]);
});
