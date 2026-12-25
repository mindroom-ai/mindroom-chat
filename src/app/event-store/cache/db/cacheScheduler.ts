/** `interactive`: something on screen waits for this read. `background`: it can wait its turn. */
export type CacheReadPriority = 'interactive' | 'background';

// Don't let room-wide scans queue multiple events/meta transactions ahead of interactive work.
const backgroundMetaReads = new Map<string, Promise<void>>();

export const enqueueBackgroundMetaRead = <T>(
  sessionId: string,
  run: () => Promise<T>
): Promise<T> => {
  const read = (backgroundMetaReads.get(sessionId) ?? Promise.resolve()).then(run);
  const release = () => {
    if (backgroundMetaReads.get(sessionId) === tail) backgroundMetaReads.delete(sessionId);
  };
  const tail = read.then(release, release);
  backgroundMetaReads.set(sessionId, tail);
  return read;
};

// Queue in JS, not IDB, so foreground reads can run between pages across DB reconnects.
const cacheWriteFlight = new Map<string, Promise<void>>();

export const enqueueCacheWrite = <T>(sessionId: string, run: () => Promise<T>): Promise<T> => {
  const result = (cacheWriteFlight.get(sessionId) ?? Promise.resolve()).then(run);
  const flight = result.then(
    () => undefined,
    () => undefined
  );
  cacheWriteFlight.set(sessionId, flight);
  void flight.then(() => {
    if (cacheWriteFlight.get(sessionId) === flight) cacheWriteFlight.delete(sessionId);
  });
  return result;
};
