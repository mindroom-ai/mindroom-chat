import { createClient, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
import type {
  CryptoBackend,
  EventDecryptionResult,
} from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeClient } from './closeClient';
import { deferred } from '../../threads/open/test-utils/deferred';
import {
  pauseBackgroundDecryption,
  prioritizeDecryption,
  queueDecryption,
} from './decryptionQueue';

const message = (ts: number, id = `$event-${ts}`) =>
  new MatrixEvent({
    event_id: id,
    origin_server_ts: ts,
    room_id: '!room:example.org',
    type: EventType.RoomMessageEncrypted,
    content: { ciphertext: 'opaque' },
  });
const clear = { clearEvent: { type: EventType.RoomMessage, content: { body: 'orchard' } } };
const setup = (decryptEvent: CryptoBackend['decryptEvent']) => {
  vi.useFakeTimers();
  const client = createClient({ baseUrl: 'https://example.org' });
  const backend = { decryptEvent: vi.fn(decryptEvent) };
  const original = backend.decryptEvent;
  queueDecryption(client, backend);
  return { client, backend, original };
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('queued decryption', () => {
  it('starts the visible tail at once, bypasses live frames and yields despite a stalled request', async () => {
    const stalled = deferred<EventDecryptionResult>();
    const { backend, original } = setup((event) =>
      event.getTs() === 269 ? stalled.promise : Promise.resolve(clear)
    );
    const visible = Array.from({ length: 140 }, (_, ts) => message(ts));
    const backlog = Array.from({ length: 130 }, (_, i) => message(140 + ((i * 7) % 130)));
    const waiting = [...backlog, ...visible].map((event) => backend.decryptEvent(event));
    visible.forEach(prioritizeDecryption);
    const live = message(0, '$io.mindroom.live.test');
    await expect(backend.decryptEvent(live)).resolves.toBe(clear);
    expect(original.mock.calls.map(([event]) => event.getId())).toEqual([live.getId()]);
    await vi.advanceTimersByTimeAsync(0);
    // All the visible rows, whatever their number, and next to them the newest batch.
    await expect(waiting.at(-1)).resolves.toBe(clear);
    expect(original).toHaveBeenCalledTimes(1 + 140 + 128);
    const arrived = backend.decryptEvent(message(270));
    await vi.advanceTimersByTimeAsync(249);
    expect(original).toHaveBeenCalledTimes(269);
    await vi.advanceTimersByTimeAsync(1);
    expect(original).toHaveBeenCalledTimes(272);
    await expect(arrived).resolves.toBe(clear);
    const order = original.mock.calls.slice(1).map(([event]) => event.getTs());
    // Newest first on screen, oldest first within a batch.
    expect(order.filter((ts) => ts < 140)).toEqual(Array.from({ length: 140 }, (_, i) => 139 - i));
    expect(order.filter((ts) => ts >= 140)).toEqual([
      ...Array.from({ length: 128 }, (_, i) => 142 + i),
      140,
      141,
      270,
    ]);
    stalled.resolve(clear);
    await Promise.all(waiting);
  });

  it('does not hold a late visible event behind the batch that is running', async () => {
    const running = deferred<EventDecryptionResult>();
    const { backend, original } = setup((event) =>
      event.getTs() > 1 ? running.promise : Promise.resolve(clear)
    );
    const backlog = Array.from({ length: 200 }, (_, ts) => backend.decryptEvent(message(ts + 2)));
    await vi.advanceTimersToNextTimerAsync();
    // One asks before it is known to show, the other after.
    const [late, later] = [message(0), message(1)];
    const shown = [backend.decryptEvent(late)];
    [late, later].forEach(prioritizeDecryption);
    shown.push(backend.decryptEvent(later));
    await vi.advanceTimersByTimeAsync(0);
    await expect(Promise.all(shown)).resolves.toEqual([clear, clear]);
    // The rest still waits for its turn.
    expect(original).toHaveBeenCalledTimes(130);
    running.resolve(clear);
    await vi.runAllTimersAsync();
    await Promise.all(backlog);
    expect(original).toHaveBeenCalledTimes(202);
  });

  it('starts what the screen asks for together, newest first, but news in order', async () => {
    const { backend, original } = setup(() => Promise.resolve(clear));
    const now = Date.now();
    const shown = [1, now - 1000, 3, now, 2].map((ts) => message(ts));
    shown.forEach(prioritizeDecryption);
    const waiting = shown.map((event) => backend.decryptEvent(event));
    expect(original).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(waiting);
    expect(original.mock.calls.map(([event]) => event.getTs())).toEqual([now - 1000, now, 3, 2, 1]);
  });

  it('starts retries on screen before the batch that was asked for first', async () => {
    const { backend, original } = setup(() => Promise.resolve(clear));
    const shown = [message(8), message(9)];
    shown.forEach(prioritizeDecryption);
    await vi.runAllTimersAsync();
    // A key arrives: the SDK retries everything that waited for it in one go.
    const retries = [message(1), message(2), ...shown].map((event) => backend.decryptEvent(event));
    await vi.runAllTimersAsync();
    await Promise.all(retries);
    expect(original.mock.calls.map(([event]) => event.getTs())).toEqual([9, 8, 1, 2]);
  });

  it('decrypts only what the screen waits for while the rest is paused', async () => {
    const { backend, original } = setup(() => Promise.resolve(clear));
    const resume = pauseBackgroundDecryption();
    const backlog = Array.from({ length: 200 }, (_, ts) => backend.decryptEvent(message(ts + 1)));
    await vi.advanceTimersByTimeAsync(1000);
    expect(original).not.toHaveBeenCalled();
    const visible = message(0);
    const shown = backend.decryptEvent(visible);
    prioritizeDecryption(visible);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(shown).resolves.toBe(clear);
    expect(original.mock.calls).toEqual([[visible]]);
    resume();
    await vi.runAllTimersAsync();
    await Promise.all(backlog);
    expect(original).toHaveBeenCalledTimes(201);
  });

  it('does not restore content to events redacted before or during decryption', async () => {
    const result = deferred<EventDecryptionResult>();
    const { client, backend, original } = setup(() => result.promise);
    const room = new Room('!room:example.org', client, '@reader:example.org');
    const queued = message(1);
    const inFlight = message(2);
    const waiting = [queued, inFlight].map((event) =>
      event.attemptDecryption(backend as unknown as CryptoBackend)
    );
    const redact = (event: MatrixEvent) =>
      event.makeRedacted(
        new MatrixEvent({ type: EventType.RoomRedaction, content: { redacts: event.getId() } }),
        room
      );
    await Promise.resolve();
    redact(queued);
    await vi.advanceTimersToNextTimerAsync();
    redact(inFlight);
    result.resolve(clear);
    await Promise.all(waiting);
    expect([queued, inFlight].map((event) => event.getClearContent())).toEqual([null, null]);
    expect(original.mock.calls.flat()).toEqual([inFlight]);
  });

  it('settles queued callers on close without starting any further decryptions', async () => {
    const result = deferred<EventDecryptionResult>();
    const { client, backend, original } = setup(() => result.promise);
    const waiting = Promise.allSettled(
      Array.from({ length: 129 }, (_, ts) => backend.decryptEvent(message(ts)))
    );
    await vi.advanceTimersToNextTimerAsync();
    closeClient(client);
    await vi.runAllTimersAsync();
    expect(original).toHaveBeenCalledTimes(128);
    result.resolve(clear);
    // The oldest was still queued; the others had already reached crypto.
    expect((await waiting).map(({ status }) => status)).toEqual([
      'rejected',
      ...Array<string>(128).fill('fulfilled'),
    ]);
  });

  it('holds nothing back once the page is hidden and its timers run late', async () => {
    const { backend, original } = setup(() => Promise.resolve(clear));
    const backlog = Array.from({ length: 200 }, (_, ts) => backend.decryptEvent(message(ts)));
    vi.stubGlobal('document', { visibilityState: 'hidden' });
    await expect(backend.decryptEvent(message(200))).resolves.toBe(clear);
    expect(original).toHaveBeenCalledTimes(1);
    await vi.advanceTimersToNextTimerAsync();
    await Promise.all(backlog);
    expect(original).toHaveBeenCalledTimes(201);
  });
});
