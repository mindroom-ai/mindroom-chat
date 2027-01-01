import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import type {
  CryptoBackend,
  EventDecryptionResult,
} from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { ClientStoppedError } from 'matrix-js-sdk/lib/errors';
import { isPageHidden } from '../../lib/isPageHidden';
import { isClientClosed, onClientClose } from './closeClient';

const BATCH = 128;
/** A missing key can wait for the server's backup details: stop waiting for that batch. */
const SLOW_BATCH_MS = 250;
const PAUSE_CHECK_MS = 20;
const onScreen = new WeakSet<MatrixEvent>();
const pauses = new Set<symbol>();
let priorityVersion = 0;

/** Decrypt this event before the ones that nothing on screen waits for. */
export const prioritizeDecryption = (event: MatrixEvent): void => {
  if (onScreen.has(event)) return;
  onScreen.add(event);
  priorityVersion += 1;
};

/**
 * Until the returned call, decrypt only what the screen waits for: any other batch would hold up
 * the next event the screen asks for.
 */
export const pauseBackgroundDecryption = (): (() => void) => {
  const pause = Symbol('pause');
  pauses.add(pause);
  return () => void pauses.delete(pause);
};

type Request = {
  event: MatrixEvent;
  resolve: (result: EventDecryptionResult | Promise<EventDecryptionResult>) => void;
  reject: (error: unknown) => void;
};

/**
 * Decrypts what is on screen first, then the newest events. Opening a room asks for thousands of
 * decryptions, and crypto works through them in order, so a batch starts only after the last one:
 * an event the screen asks for later goes next, and the page paints in between.
 */
export const queueDecryption = (
  client: MatrixClient,
  crypto: Pick<CryptoBackend, 'decryptEvent'> | undefined
): void => {
  if (typeof crypto?.decryptEvent !== 'function') return;
  const decrypt = crypto.decryptEvent.bind(crypto);
  const queued: Request[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sortedVersion = -1;

  const pump = () => {
    if (sortedVersion !== priorityVersion) {
      queued.sort(
        ({ event: a }, { event: b }) =>
          Number(onScreen.has(a)) - Number(onScreen.has(b)) || a.getTs() - b.getTs()
      );
      sortedVersion = priorityVersion;
    }
    const next = queued.at(-1)?.event;
    if (next && pauses.size > 0 && !onScreen.has(next) && !isPageHidden()) {
      timer = setTimeout(pump, PAUSE_CHECK_MS);
      return;
    }
    // What the screen waits for goes alone: crypto finishes the events of a batch together.
    const start = Math.max(
      0,
      queued.findIndex(({ event }) => onScreen.has(event)),
      queued.length - BATCH
    );
    // Oldest first within the batch: a room's newest notification must come last.
    const batch = queued.splice(isPageHidden() ? 0 : start);
    if (!batch.length) {
      timer = undefined;
      return;
    }
    const slow = setTimeout(pump, SLOW_BATCH_MS);
    timer = slow;
    const running = batch.map(({ event, resolve }) => {
      const result = event.isRedacted()
        ? { clearEvent: { type: event.getWireType(), content: {} } }
        : decrypt(event);
      resolve(result);
      return result;
    });
    void Promise.allSettled(running).then(() => {
      if (timer !== slow) return;
      clearTimeout(slow);
      timer = setTimeout(pump, 0);
    });
  };

  crypto.decryptEvent = (event) => {
    if (isClientClosed(client)) return Promise.reject(new ClientStoppedError());
    // A hidden page paints nothing, and its late timers would hold back notifications.
    if (isPageHidden() || event.getId()?.startsWith('$io.mindroom.live.')) return decrypt(event);
    return new Promise((resolve, reject) => {
      queued.push({ event, resolve, reject });
      sortedVersion = -1;
      timer ??= setTimeout(pump, 0);
    });
  };

  onClientClose(client, () => {
    clearTimeout(timer);
    queued.splice(0).forEach(({ reject }) => reject(new ClientStoppedError()));
  });
};
