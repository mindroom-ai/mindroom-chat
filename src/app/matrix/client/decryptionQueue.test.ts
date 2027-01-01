import { createClient, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
import type {
  CryptoBackend,
  EventDecryptionResult,
} from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeClient } from './closeClient';
import { deferred } from '../../threads/open/test-utils/deferred';
import { prioritizeDecryption, queueDecryption } from './decryptionQueue';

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
      event.getTs() === 9 ? stalled.promise : Promise.resolve(clear)
    );
    const visible = Array.from({ length: 10 }, (_, ts) => message(ts));
    const backlog = Array.from({ length: 30 }, (_, i) => message(10 + ((i * 7) % 30)));
    const waiting = [...backlog, ...visible].map((event) => backend.decryptEvent(event));
    visible.forEach(prioritizeDecryption);
    const live = message(0, '$io.mindroom.live.test');
    await expect(backend.decryptEvent(live)).resolves.toBe(clear);
    expect(original.mock.calls.map(([event]) => event.getId())).toEqual([live.getId()]);
    await vi.advanceTimersToNextTimerAsync();
    expect(original.mock.calls.flat()).toEqual([live, ...visible.slice(2).reverse()]);
    await expect(waiting.at(-2)).resolves.toBe(clear);
    const arrived = backend.decryptEvent(message(40));
    await vi.runAllTimersAsync();
    await expect(arrived).resolves.toBe(clear);
    expect(original.mock.calls.map(([event]) => event.getTs())).toEqual([
      0,
      ...Array.from({ length: 10 }, (_, i) => 9 - i),
      40,
      ...Array.from({ length: 30 }, (_, i) => 39 - i),
    ]);
    stalled.resolve(clear);
    await Promise.all(waiting);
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
      Array.from({ length: 9 }, (_, ts) => backend.decryptEvent(message(ts)))
    );
    await vi.advanceTimersToNextTimerAsync();
    closeClient(client);
    await vi.runAllTimersAsync();
    expect(original).toHaveBeenCalledTimes(8);
    result.resolve(clear);
    // The oldest was still queued; the others had already reached crypto.
    expect((await waiting).map(({ status }) => status)).toEqual([
      'rejected',
      ...Array<string>(8).fill('fulfilled'),
    ]);
  });

  it('holds nothing back once the page is hidden and its timers run late', async () => {
    const { backend, original } = setup(() => Promise.resolve(clear));
    const backlog = Array.from({ length: 20 }, (_, ts) => backend.decryptEvent(message(ts)));
    vi.stubGlobal('document', { visibilityState: 'hidden' });
    await expect(backend.decryptEvent(message(20))).resolves.toBe(clear);
    expect(original).toHaveBeenCalledTimes(1);
    await vi.advanceTimersToNextTimerAsync();
    await Promise.all(backlog);
    expect(original).toHaveBeenCalledTimes(21);
  });
});
