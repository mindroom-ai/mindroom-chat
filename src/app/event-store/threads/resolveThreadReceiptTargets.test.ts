import { createClient, MatrixEvent, Room, RoomEvent } from 'matrix-js-sdk';
import { beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '../../threads/open/test-utils/deferred';
import {
  exactThreadReceiptState,
  keepUnthreadedReceiptEvents,
  receiptReadTs,
  rememberReceiptTargetTs,
} from '../../matrix/receiptReadTs';
import { createBackfillScheduler } from '../engine/backfillScheduler';
import { loadCachedRoomEvent, loadCachedThreadEvent } from '../cache/eventRepository';
import { resolveThreadReceiptTargets } from './resolveThreadReceiptTargets';

vi.mock('../cache/eventRepository', () => ({
  loadCachedRoomEvent: vi.fn(),
  loadCachedThreadEvent: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(loadCachedThreadEvent).mockResolvedValue(undefined);
  vi.mocked(loadCachedRoomEvent).mockResolvedValue(undefined);
});

const setup = () => {
  const userId = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room('!receipt-repair:example.org', mx, userId);
  const fetchEvent = vi.spyOn(mx, 'fetchRoomEvent');
  const scheduler = createBackfillScheduler();
  const owner = new AbortController();
  const resolve = (...ids: string[]) =>
    resolveThreadReceiptTargets(
      { scheduler, sessionId: 'session' },
      room,
      '$root',
      new Set(ids),
      owner.signal
    );
  return { fetchEvent, room, resolve, scheduler, owner };
};

const raw = (id: string, origin_server_ts: number, target = '$root', rel_type = 'm.thread') => ({
  event_id: id,
  origin_server_ts,
  sender: '@writer:example.org',
  type: 'm.room.encrypted',
  content: { 'm.relates_to': { rel_type, event_id: target } },
});

it('takes exact timestamps from thread and room caches without requesting or decrypting events', async () => {
  const { fetchEvent, room, resolve, scheduler } = setup();
  vi.mocked(loadCachedThreadEvent).mockResolvedValueOnce(raw('$thread-cache', 240));
  vi.mocked(loadCachedRoomEvent).mockResolvedValueOnce(raw('$room-cache', 280));
  resolve('$thread-cache', '$room-cache');
  await vi.waitFor(() => expect(scheduler.pendingJobs()).toHaveLength(0));
  expect(receiptReadTs(room, room, '$thread-cache', -1)).toBe(240);
  expect(receiptReadTs(room, room, '$room-cache', -1)).toBe(280);
  expect(fetchEvent).not.toHaveBeenCalled();
});

it('bounds and deduplicates requests and does not retry missing targets', async () => {
  const { fetchEvent, room, resolve, scheduler } = setup();
  const first = deferred<ReturnType<typeof raw>>();
  const second = deferred<ReturnType<typeof raw>>();
  fetchEvent
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockRejectedValueOnce({ errcode: 'M_NOT_FOUND' });
  resolve('$remote-one', '$remote-two', '$gone');
  resolve('$remote-one', '$gone');
  await vi.waitFor(() => expect(fetchEvent).toHaveBeenCalledTimes(2));
  first.resolve(raw('$remote-one', 310));
  second.resolve(raw('$remote-two', 320));
  await vi.waitFor(() => expect(scheduler.pendingJobs()).toHaveLength(0));
  expect(fetchEvent).toHaveBeenCalledTimes(3);
  expect(receiptReadTs(room, room, '$remote-one', -1)).toBe(310);
  expect(receiptReadTs(room, room, '$gone', -1)).toBe(-1);
  resolve('$gone');
  expect(scheduler.pendingJobs()).toHaveLength(0);
});

it.each(['success', 'failure', 'owner abort', 'engine stop', 'sync delivery'] as const)(
  'uses one abortable retry of a transient receipt error (%s)',
  async (outcome) => {
    vi.useFakeTimers();
    const { room, fetchEvent, resolve, owner, scheduler } = setup();
    try {
      const id = '$late-receipt';
      const error = new Error('timed out');
      fetchEvent.mockRejectedValueOnce(error);
      if (outcome === 'failure') fetchEvent.mockRejectedValue(error);
      else fetchEvent.mockResolvedValue(raw(id, 300));
      resolve(id);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(fetchEvent).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1);
      if (outcome === 'owner abort') owner.abort();
      if (outcome === 'engine stop') scheduler.abortAll();
      if (outcome === 'sync delivery') rememberReceiptTargetTs(room, id, 280, '$root');
      if (owner.signal.aborted || outcome === 'engine stop') expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      const calls = outcome === 'success' || outcome === 'failure' ? 2 : 1;
      expect(fetchEvent).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchEvent).toHaveBeenCalledTimes(calls);
      expect(vi.getTimerCount()).toBe(0);
      expect(receiptReadTs(room, room, id, -1)).toBe(
        outcome === 'success' ? 300 : outcome === 'sync delivery' ? 280 : -1
      );
    } finally {
      owner.abort();
      vi.useRealTimers();
    }
  }
);

it('cancels pending and active requests when leaving the room', async () => {
  const { fetchEvent, owner, resolve, room, scheduler } = setup();
  const pending = deferred<ReturnType<typeof raw>>();
  fetchEvent.mockReturnValueOnce(pending.promise).mockReturnValueOnce(pending.promise);
  resolve('$cancelled-one', '$cancelled-two', '$queued');
  await vi.waitFor(() => expect(fetchEvent).toHaveBeenCalledTimes(2));
  owner.abort();
  expect(fetchEvent.mock.calls[0]?.[2]?.abortSignal?.aborted).toBe(true);
  pending.reject({ errcode: 'M_NOT_FOUND' });
  await vi.waitFor(() => expect(scheduler.pendingJobs()).toHaveLength(0));
  expect(fetchEvent).toHaveBeenCalledTimes(2);
  expect(receiptReadTs(room, room, '$cancelled-one', -1)).toBe(-1);
  fetchEvent.mockResolvedValueOnce(raw('$cancelled-one', 320));
  resolveThreadReceiptTargets(
    { scheduler, sessionId: 'session' },
    room,
    '$root',
    new Set(['$cancelled-one']),
    new AbortController().signal
  );
  await vi.waitFor(() => expect(receiptReadTs(room, room, '$cancelled-one', -1)).toBe(320));
});

it.each([
  ['m.replace', '$root'],
  ['m.replace', '$foreign'],
  ['m.annotation', '$root'],
  ['m.annotation', '$foreign'],
])(
  'checks an unloaded %s parent in %s before accepting the timestamp',
  async (relationType, parentThread) => {
    const { room, fetchEvent, resolve, scheduler } = setup();
    const mx = room.client;
    const userId = room.myUserId;
    const stop = keepUnthreadedReceiptEvents(mx);
    mx.emit(
      RoomEvent.Receipt,
      new MatrixEvent({
        type: 'm.receipt',
        content: {
          $edit: { 'm.read': { [userId]: { thread_id: '$root', ts: 900 } } },
        },
      }),
      room
    );
    const read = () => exactThreadReceiptState(room, userId, '$root');
    expect(read().missingTargets.has('$edit')).toBe(true);
    fetchEvent
      .mockResolvedValueOnce(raw('$edit', 400, '$parent', relationType))
      .mockResolvedValueOnce(raw('$parent', 190, parentThread));
    resolve('$edit');
    await vi.waitFor(() => expect(scheduler.pendingJobs()).toHaveLength(0));
    expect(fetchEvent.mock.calls.map(([, id]) => id)).toEqual(['$edit', '$parent']);
    expect(read().readUpToTs).toBe(parentThread === '$root' ? 400 : undefined);
    stop();
  }
);

it('looks up ancestors beyond the fetched parent by their own IDs', async () => {
  const { room, fetchEvent, resolve, scheduler } = setup();
  vi.spyOn(room, 'findEventById').mockImplementation((id) =>
    id === '$poll' ? new MatrixEvent(raw('$poll', 190)) : undefined
  );
  fetchEvent
    .mockResolvedValueOnce(raw('$target', 400, '$vote', 'm.annotation'))
    .mockResolvedValueOnce(raw('$vote', 300, '$poll', 'm.reference'));
  resolve('$target');
  await vi.waitFor(() => expect(scheduler.pendingJobs()).toHaveLength(0));
  expect(fetchEvent.mock.calls.map(([, id]) => id)).toEqual(['$target', '$vote']);
  expect(receiptReadTs(room, room, '$target', -1)).toBe(400);
});
