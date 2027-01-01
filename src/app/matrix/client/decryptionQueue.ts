import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import type {
  CryptoBackend,
  EventDecryptionResult,
} from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { ClientStoppedError } from 'matrix-js-sdk/lib/errors';
import { isPageHidden } from '../../lib/isPageHidden';
import { isClientClosed, onClientClose } from './closeClient';

const BATCH = 8;
const onScreen = new WeakSet<MatrixEvent>();
let priorityVersion = 0;

/** Decrypt this event before the ones that nothing on screen waits for. */
export const prioritizeDecryption = (event: MatrixEvent): void => {
  if (onScreen.has(event)) return;
  onScreen.add(event);
  priorityVersion += 1;
};

type Request = {
  event: MatrixEvent;
  resolve: (result: EventDecryptionResult | Promise<EventDecryptionResult>) => void;
  reject: (error: unknown) => void;
};

/**
 * Decrypts what is on screen first, then the newest events, and lets the page paint between
 * batches. Opening a room asks for thousands of decryptions that otherwise run back to back.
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
    const batch = queued.splice(isPageHidden() ? 0 : -BATCH).reverse();
    // Not awaited: a decryption without its key can wait for the key backup.
    timer = queued.length ? setTimeout(pump, 0) : undefined;
    batch.forEach(({ event, resolve }) =>
      resolve(
        event.isRedacted()
          ? { clearEvent: { type: event.getWireType(), content: {} } }
          : decrypt(event)
      )
    );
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
