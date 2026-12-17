import { isNotTranscribed, type LiveCall, type TranscriptionClient } from './api';

/** Timeout for each carrier's live read. */
const READ_TIMEOUT_MS = 10_000;

/** Resolves true after `ms`, or false as soon as `signal` aborts. */
export const sleep = (ms: number, signal: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Reads the room's live call every `everyMs` until `signal` aborts, handing on each read. Each read
 * asks only for the lines after the last one read, and the first after `from`, the last line that
 * earlier reads read; MindRoom answers all of a new call's lines for a line of another call. A read
 * that fails or times out is reported (`onFailure`) and the next one tries again. A reader can
 * ignore a result by returning undefined, without moving the cursor. Returning false from
 * `onLive` discards the cursor when the consumer drops its history.
 * Resolves `not-transcribed` as soon as MindRoom says the room is not transcribed (404 or 403), and
 * undefined once aborted.
 */
export const pollLiveCall = async (
  client: { live(...args: Parameters<TranscriptionClient['live']>): Promise<LiveCall | undefined> },
  roomId: string,
  everyMs: number,
  signal: AbortSignal,
  onLive: (live: LiveCall) => void | false,
  onFailure?: (error: unknown) => void,
  from?: string
): Promise<'not-transcribed' | undefined> => {
  let after = from;
  do {
    try {
      const live = await client.live(roomId, after, signal, READ_TIMEOUT_MS);
      if (signal.aborted) return undefined;
      if (live) after = onLive(live) === false ? undefined : (live.lines.at(-1)?.id ?? after);
    } catch (error) {
      if (signal.aborted) return undefined;
      if (isNotTranscribed(error)) return 'not-transcribed';
      onFailure?.(error);
    }
  } while (await sleep(everyMs, signal));
  return undefined;
};
