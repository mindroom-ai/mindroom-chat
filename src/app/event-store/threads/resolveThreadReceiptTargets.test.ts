import { createClient, Room } from 'matrix-js-sdk';
import { beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '../../threads/open/test-utils/deferred';
import { receiptTargetTs } from '../../matrix/receiptReadTs';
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

const raw = (id: string, origin_server_ts: number) => ({
  event_id: id,
  origin_server_ts,
  sender: '@writer:example.org',
  type: 'm.room.encrypted',
  content: {},
});

it('takes exact timestamps from thread and room caches without requesting or decrypting events', async () => {
  const { fetchEvent, room, resolve, scheduler } = setup();
  vi.mocked(loadCachedThreadEvent).mockResolvedValueOnce(raw('$thread-cache', 240));
  vi.mocked(loadCachedRoomEvent).mockResolvedValueOnce(raw('$room-cache', 280));
  resolve('$thread-cache', '$room-cache');
  await vi.waitFor(() => expect(scheduler.pendingJobs()).toHaveLength(0));
  expect(receiptTargetTs(room, room, '$thread-cache')).toBe(240);
  expect(receiptTargetTs(room, room, '$room-cache')).toBe(280);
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
  expect(receiptTargetTs(room, room, '$remote-one')).toBe(310);
  expect(receiptTargetTs(room, room, '$gone')).toBeUndefined();
  resolve('$gone');
  expect(scheduler.pendingJobs()).toHaveLength(0);
});

it('cancels pending and active requests when leaving the room', async () => {
  const { fetchEvent, owner, resolve, room, scheduler } = setup();
  const pending = deferred<ReturnType<typeof raw>>();
  fetchEvent.mockReturnValue(pending.promise);
  resolve('$cancelled-one', '$cancelled-two', '$queued');
  await vi.waitFor(() => expect(fetchEvent).toHaveBeenCalledTimes(2));
  owner.abort();
  expect(fetchEvent.mock.calls[0]?.[2]?.abortSignal?.aborted).toBe(true);
  pending.resolve(raw('$cancelled-one', 320));
  await vi.waitFor(() => expect(scheduler.pendingJobs()).toHaveLength(0));
  expect(fetchEvent).toHaveBeenCalledTimes(2);
  expect(receiptTargetTs(room, room, '$cancelled-one')).toBeUndefined();
});
