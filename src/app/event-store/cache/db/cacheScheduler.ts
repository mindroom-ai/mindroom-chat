/**
 * Decides when a session's queued event cache work starts. IndexedDB runs overlapping transactions
 * in the order they were created, so a write behind a long read also holds up every later read.
 * A job waiting here has created no transaction and holds up nobody.
 * A single small read for the screen needs no turn.
 *
 * `interactive`: reads for the current view, including its post-restore catch-up.
 * `write`: event saves, deletes and open stamps, one at a time.
 * `background`: every other queued read and save, one at a time. The final transaction of an event
 * save or open stamp takes a turn here too. A delete needs no background turn.
 *
 * A `write` job may wait for a `background` turn, never the reverse. No job waits for its own lane,
 * the network or the user. A job checks its leases when it starts, and again in its transaction.
 */
type CacheLane = 'interactive' | 'write' | 'background';

/** A new write waits for the reads already running, so this is how many reads it can wait for. */
const MAX_INTERACTIVE_READS = 16;

/** First come, first served, with at most `limit` running jobs per session. */
const createLane = (limit: number) => {
  const sessions = new Map<string, { running: number; waiting: (() => void)[] }>();
  return <T>(sessionId: string, run: () => Promise<T>): Promise<T> => {
    const lane = sessions.get(sessionId) ?? { running: 0, waiting: [] };
    sessions.set(sessionId, lane);
    let turn = Promise.resolve();
    if (lane.running < limit) lane.running += 1;
    else turn = new Promise((start) => lane.waiting.push(start));
    // Even a free lane starts the job after the caller's turn, so a new batch can still fill.
    const result = turn.then(run);
    const release = () => {
      // Pass the slot on. The last job of a session leaves no entry behind.
      const next = lane.waiting.shift();
      if (next) next();
      else if ((lane.running -= 1) === 0) sessions.delete(sessionId);
    };
    // Not inside the job: a caller awaiting `result` must continue before the next job starts.
    void result.then(release, release);
    return result;
  };
};

const lanes = {
  interactive: createLane(MAX_INTERACTIVE_READS),
  write: createLane(1),
  background: createLane(1),
};

export const enqueueCacheWork = <T>(
  sessionId: string,
  lane: CacheLane,
  run: () => Promise<T>
): Promise<T> => lanes[lane](sessionId, run);

// Already queued event saves hold the write slot through their transaction, including its background turn.
export const waitForQueuedEventSaves = (sessionId: string) =>
  enqueueCacheWork(sessionId, 'write', () => Promise.resolve());
