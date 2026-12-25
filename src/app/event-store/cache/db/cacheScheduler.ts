/** `interactive`: something on screen waits for this read. `background`: it can wait its turn. */
export type CachePriority = 'interactive' | 'background';

// Admit one background operation per cache at a time so interactive reads can go next.
const backgroundWork = new Map<string, Promise<void>>();
export const enqueueCacheBackgroundWork = <T>(
  sessionId: string,
  run: () => Promise<T>
): Promise<T> => {
  const work = (backgroundWork.get(sessionId) ?? Promise.resolve()).then(run);
  const release = () => {
    if (backgroundWork.get(sessionId) === tail) backgroundWork.delete(sessionId);
  };
  const tail = work.then(release, release);
  backgroundWork.set(sessionId, tail);
  return work;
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
