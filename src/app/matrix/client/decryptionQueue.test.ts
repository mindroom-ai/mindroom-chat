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
  it('prioritizes the visible tail, bypasses live frames and yields despite a stalled request', async () => {
    const stalled = deferred<EventDecryptionResult>();
    const { backend, original } = setup((event) =>
      event.getTs() === 139 ? stalled.promise : Promise.resolve(clear)
    );
    const visible = Array.from({ length: 140 }, (_, ts) => message(ts));
    const backlog = Array.from({ length: 130 }, (_, i) => message(140 + ((i * 7) % 130)));
    const waiting = [...backlog, ...visible].map((event) => backend.decryptEvent(event));
    visible.forEach(prioritizeDecryption);
    const live = message(0, '$io.mindroom.live.test');
    await expect(backend.decryptEvent(live)).resolves.toBe(clear);
    expect(original.mock.calls.map(([event]) => event.getId())).toEqual([live.getId()]);
    await vi.advanceTimersToNextTimerAsync();
    expect(original.mock.calls.flat()).toEqual([live, ...visible.slice(12)]);
    await expect(waiting.at(-2)).resolves.toBe(clear);
    const arrived = backend.decryptEvent(message(270));
    await vi.advanceTimersByTimeAsync(249);
    expect(original).toHaveBeenCalledTimes(129);
    await vi.advanceTimersByTimeAsync(1);
    // The rest of the visible rows go alone.
    expect(original).toHaveBeenCalledTimes(141);
    await vi.runAllTimersAsync();
    await expect(arrived).resolves.toBe(clear);
    expect(original.mock.calls.map(([event]) => event.getTs())).toEqual([
      0,
      // Newest batch first, oldest first within each.
      ...Array.from({ length: 128 }, (_, i) => 12 + i),
      ...Array.from({ length: 12 }, (_, i) => i),
      ...Array.from({ length: 128 }, (_, i) => 143 + i),
      ...Array.from({ length: 3 }, (_, i) => 140 + i),
    ]);
    stalled.resolve(clear);
    await Promise.all(waiting);
  });

  it('asks for a late visible event right after the batch that is running', async () => {
    const running = deferred<EventDecryptionResult>();
    const { backend, original } = setup(() => running.promise);
    const backlog = Array.from({ length: 200 }, (_, ts) => backend.decryptEvent(message(ts + 1)));
    await vi.advanceTimersToNextTimerAsync();
    const late = message(0);
    prioritizeDecryption(late);
    backlog.push(backend.decryptEvent(late));
    await vi.advanceTimersByTimeAsync(100);
    expect(original).toHaveBeenCalledTimes(128);
    running.resolve(clear);
    await vi.advanceTimersByTimeAsync(0);
    expect(original.mock.calls[128]).toEqual([late]);
    await vi.runAllTimersAsync();
    await Promise.all(backlog);
    expect(original).toHaveBeenCalledTimes(201);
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
      event.attemptDecryption(backend as CryptoBackend)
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
