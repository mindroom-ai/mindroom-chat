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
/** How recent a message must be to notify: `MESSAGE_NOTIFY_MAX_AGE_MS`, from a higher layer. */
const NEWS_MS = 2 * 60 * 1000;
const onScreen = new WeakSet<MatrixEvent>();
const pauses = new Set<symbol>();
/** For each open client: starts what the screen waits for. */
const visibleStarts = new Set<() => void>();

/** Decrypt this event next: a row on screen waits for it. */
export const prioritizeDecryption = (event: MatrixEvent): void => {
  if (onScreen.has(event)) return;
  onScreen.add(event);
  visibleStarts.forEach((start) => start());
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

const oldestFirst = ({ event: a }: Request, { event: b }: Request) => a.getTs() - b.getTs();

/**
 * Decrypts what is on screen first, and the rest in batches, newest first. Opening a room asks
 * for thousands of decryptions, and crypto works through them in order: a batch starts only after
 * the last one, so what the screen asks for later waits for one at most, and the page paints in
 * between. Within a batch the oldest goes first: a room's newest notification must come last.
 * On screen that holds for messages that can notify; the others go newest first, because a thread
 * opens at its end, where a row that gets its text late moves all the rows above it.
 */
export const queueDecryption = (
  client: MatrixClient,
  crypto: Pick<CryptoBackend, 'decryptEvent'> | undefined
): void => {
  if (typeof crypto?.decryptEvent !== 'function') return;
  const decrypt = crypto.decryptEvent.bind(crypto);
  let queued: Request[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let visibleTimer: ReturnType<typeof setTimeout> | undefined;

  const start = (batch: Request[]) =>
    Promise.allSettled(
      batch.map(({ event, resolve }) => {
        const result = event.isRedacted()
          ? { clearEvent: { type: event.getWireType(), content: {} } }
          : decrypt(event);
        resolve(result);
        return result;
      })
    );

  const startVisible = () => {
    clearTimeout(visibleTimer);
    visibleTimer = undefined;
    const visible = queued.filter(({ event }) => onScreen.has(event));
    if (!visible.length) return;
    queued = queued.filter(({ event }) => !onScreen.has(event));
    visible.sort(oldestFirst);
    const newsStart = Date.now() - NEWS_MS;
    const isNews = ({ event }: Request) => event.getTs() >= newsStart;
    const older = visible.filter((request) => !isNews(request));
    void start([...visible.filter(isNews), ...older.reverse()]);
  };

  const pump = () => {
    // A batch must not take along what the screen just asked for.
    if (!isPageHidden()) startVisible();
    if (queued.length > 0 && pauses.size > 0 && !isPageHidden()) {
      timer = setTimeout(pump, PAUSE_CHECK_MS);
      return;
    }
    const batch = queued.sort(oldestFirst).splice(isPageHidden() ? 0 : -BATCH);
    if (!batch.length) {
      timer = undefined;
      return;
    }
    const slow = setTimeout(pump, SLOW_BATCH_MS);
    timer = slow;
    void start(batch).then(() => {
      if (timer !== slow) return;
      clearTimeout(slow);
      timer = setTimeout(pump, 0);
    });
  };

  // A commit asks for one row after another: start them together.
  const visibleSoon = () => {
    visibleTimer ??= setTimeout(startVisible, 0);
  };
  visibleStarts.add(visibleSoon);

  crypto.decryptEvent = (event) => {
    if (isClientClosed(client)) return Promise.reject(new ClientStoppedError());
    // A hidden page paints nothing, and its late timers would hold back notifications.
    if (isPageHidden() || event.getId()?.startsWith('$io.mindroom.live.')) return decrypt(event);
    return new Promise((resolve, reject) => {
      queued.push({ event, resolve, reject });
      if (onScreen.has(event)) visibleSoon();
      else timer ??= setTimeout(pump, 0);
    });
  };

  onClientClose(client, () => {
    visibleStarts.delete(visibleSoon);
    clearTimeout(timer);
    clearTimeout(visibleTimer);
    queued.splice(0).forEach(({ reject }) => reject(new ClientStoppedError()));
  });
};
