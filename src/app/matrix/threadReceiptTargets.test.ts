// @vitest-environment jsdom
import { createClient, EventStatus, MatrixEvent, Room, RoomEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { markThreadAsRead } from '../notifications/readReceipts';
import { deferred } from '../threads/open/test-utils/deferred';
import { onClientClose, markClientClosed } from './client/closeClient';
import {
  exactThreadReceiptState,
  keepUnthreadedReceiptEvents,
  onReceiptProofHydrated,
  receiptEventsVersion,
} from './receiptReadTs';
import {
  clearThreadReceiptTargets,
  getRoomReceiptTargetTs,
  getThreadReceiptTargetTs,
  rememberThreadReceiptTargets,
} from './threadReceiptTargets';

const ME = '@me:example.org';
const OTHER = '@other:example.org';
const ROOM = '!room:example.org';
const ROOT = '$root';
const KEY = `mindroom.threadReceiptTargets:${encodeURIComponent(ME)}`;

const evidence = (eventId: string, ts: number, roomId = ROOM, threadId = ROOT) => ({
  threadId,
  raw: {
    event_id: eventId,
    room_id: roomId,
    origin_server_ts: ts,
    sender: OTHER,
    type: 'm.room.message',
    content: { body: 'Not stored', 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } },
    unsigned: {},
  },
  find: () => undefined,
});
const timestamp = (eventId: string) => getThreadReceiptTargetTs(ME, ROOM, ROOT, eventId);

const activeRoom = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  const room = new Room(ROOM, mx, ME);
  mx.store.storeRoom(room);
  onClientClose(mx, keepUnthreadedReceiptEvents(mx));
  onTestFinished(() => markClientClosed(mx));
  const receive = (...ids: string[]) =>
    mx.emit(
      RoomEvent.Receipt,
      new MatrixEvent({
        type: 'm.receipt',
        content: Object.fromEntries(
          ids.map((id, index) => [
            id,
            {
              [index === 0 ? 'm.read' : 'm.read.private']: { [ME]: { ts: 5000, thread_id: ROOT } },
            },
          ])
        ),
      }),
      room
    );
  return { mx, room, receive };
};

afterEach(() => {
  vi.restoreAllMocks();
  clearThreadReceiptTargets(ME);
  clearThreadReceiptTargets(OTHER);
});

it('writes a receipt event batch once, with only the verified IDs and timestamps', () => {
  const { room, receive } = activeRoom();
  room.addKnownEvent(new MatrixEvent(evidence('$first', 200).raw));
  room.addKnownEvent(new MatrixEvent(evidence('$second', 300).raw));
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  receive('$first', '$second');
  expect(writes).toHaveBeenCalledExactlyOnceWith(
    KEY,
    JSON.stringify([
      [ROOM, ROOT, '$second', 300],
      [ROOM, ROOT, '$first', 200],
    ])
  );
  receive('$first', '$second');
  expect(writes).toHaveBeenCalledOnce();
  expect(timestamp('$first')).toBe(200);
  expect(getThreadReceiptTargetTs(ME, ROOM, '$elsewhere', '$first')).toBeUndefined();
  expect(getRoomReceiptTargetTs(OTHER, ROOM, '$first')).toBeUndefined();
  expect(getRoomReceiptTargetTs(ME, '!elsewhere:example.org', '$first')).toBeUndefined();
});

it('does not cache a sending echo or an already redacted target', () => {
  const { room, receive } = activeRoom();
  const sending = new MatrixEvent(evidence('$sending', 100).raw);
  sending.setStatus(EventStatus.SENDING);
  const redacted = new MatrixEvent(evidence('$redacted', 200).raw);
  redacted.makeRedacted(new MatrixEvent({ type: 'm.room.redaction', redacts: '$redacted' }), room);
  room.addKnownEvent(sending);
  room.addKnownEvent(redacted);
  receive('$sending', '$redacted');
  expect(timestamp('$sending')).toBeUndefined();
  expect(timestamp('$redacted')).toBeUndefined();
  expect(localStorage.getItem(KEY)).toBeNull();
});

it.each(['$other', 'main'])(
  'prefers contradictory live %s ownership over a cached fact',
  (scope) => {
    const { room, receive } = activeRoom();
    rememberThreadReceiptTargets(ME, ROOM, [evidence('$edit', 2400)]);
    receive('$edit');
    const read = (knownEvents: MatrixEvent[] = []) =>
      exactThreadReceiptState(room, ME, ROOT, { knownEvents }).readUpToTs;
    expect(read()).toBe(2400);
    const live = new MatrixEvent(evidence('$edit', 2400, ROOM, scope).raw);
    if (scope === 'main') live.event.content = { body: 'Main timeline' };
    expect(read([live])).toBeUndefined();
    expect(timestamp('$edit')).toBe(2400);
  }
);

it('invalidates an active receipt on cross-tab writes and stops notifying on close', () => {
  const { mx, room, receive } = activeRoom();
  const hydrated = vi.fn();
  const otherSubscriber = vi.fn();
  onReceiptProofHydrated(mx, hydrated);
  const stopOtherSubscriber = onReceiptProofHydrated(mx, otherSubscriber);
  receive('$target');
  const before = receiptEventsVersion(room);
  const read = () => exactThreadReceiptState(room, ME, ROOT).readUpToTs;
  expect(read()).toBeUndefined();
  const pushStorage = (value: string | null) => {
    if (value === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, value);
    window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: value }));
  };
  const facts = JSON.stringify([[ROOM, ROOT, '$target', 2400]]);
  pushStorage(facts);
  expect(read()).toBe(2400);
  expect(receiptEventsVersion(room)).toBe(before + 1);
  expect(hydrated).toHaveBeenCalledExactlyOnceWith(ROOM);
  expect(otherSubscriber).toHaveBeenCalledExactlyOnceWith(ROOM);
  pushStorage(facts);
  expect(hydrated).toHaveBeenCalledOnce();
  stopOtherSubscriber();
  pushStorage(null);
  expect(hydrated).toHaveBeenCalledTimes(2);
  expect(otherSubscriber).toHaveBeenCalledOnce();
  markClientClosed(mx);
  pushStorage(facts);
  expect(read()).toBe(2400);
  expect(receiptEventsVersion(room)).toBe(before + 2);
  expect(hydrated).toHaveBeenCalledTimes(2);
});

it('does not recreate the cleared cache when a thread tail fetch completes after close', async () => {
  const { mx } = activeRoom();
  rememberThreadReceiptTargets(ME, ROOM, [evidence('$existing', 100)]);
  expect(localStorage.getItem(KEY)).not.toBeNull();
  const tail = deferred<Awaited<ReturnType<typeof mx.fetchRelations>>>();
  const fetch = vi
    .spyOn(mx, 'fetchRelations')
    .mockReturnValueOnce(tail.promise)
    .mockResolvedValue({ chunk: [] });
  const send = vi.spyOn(mx, 'sendReceipt').mockResolvedValue({});

  const read = markThreadAsRead(mx, ROOM, ROOT, false);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  markClientClosed(mx);
  clearThreadReceiptTargets(ME);
  tail.resolve({ chunk: [evidence('$fetched-reply', 200).raw] });
  await read;

  expect(send).not.toHaveBeenCalled();
  expect(localStorage.getItem(KEY)).toBeNull();
  expect(timestamp('$fetched-reply')).toBeUndefined();
});

it('merges other tabs before writing and retains facts through quota failures', () => {
  expect(timestamp('$other-tab')).toBeUndefined();
  localStorage.setItem(KEY, JSON.stringify([[ROOM, ROOT, '$other-tab', 100]]));
  const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  rememberThreadReceiptTargets(ME, ROOM, [evidence('$memory-only', 200)]);
  rememberThreadReceiptTargets(ME, ROOM, [evidence('$still-memory', 300)]);
  expect(timestamp('$other-tab')).toBe(100);
  expect(timestamp('$memory-only')).toBe(200);
  expect(timestamp('$still-memory')).toBe(300);
  writes.mockRestore();
  rememberThreadReceiptTargets(ME, ROOM, [evidence('$new', 400)]);
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual([
    [ROOM, ROOT, '$new', 400],
    [ROOM, ROOT, '$still-memory', 300],
    [ROOM, ROOT, '$memory-only', 200],
    [ROOM, ROOT, '$other-tab', 100],
  ]);
});

it('evicts the oldest targets per room and across the entire account', () => {
  rememberThreadReceiptTargets(
    ME,
    ROOM,
    Array.from({ length: 201 }, (_, i) => evidence(`$reply${i}`, i))
  );
  expect(timestamp('$reply0')).toBeUndefined();
  expect(timestamp('$reply1')).toBe(1);
  for (let i = 0; i < 5; i++) {
    const room = `!room${i}:example.org`;
    const count = i === 4 ? 1 : 200;
    rememberThreadReceiptTargets(
      ME,
      room,
      Array.from({ length: count }, (_, j) => evidence(`$target${j}`, 1000 + i * 200 + j, room))
    );
  }
  expect(timestamp('$reply1')).toBeUndefined();
  expect(timestamp('$reply2')).toBe(2);
  expect(getRoomReceiptTargetTs(ME, '!room4:example.org', '$target0')).toBe(1800);
  expect(JSON.parse(localStorage.getItem(KEY)!)).toHaveLength(1000);
});
