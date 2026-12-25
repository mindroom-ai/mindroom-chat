/**
 * Decides when a session's queued event cache work starts. IndexedDB runs overlapping transactions
 * in the order they were created, so a write behind a long read also holds up every later read.
 * A job waiting here has created no transaction and holds up nobody.
 * A single small read for the screen needs no turn.
 *
 * A job ends when its own transactions end. It must not wait for the network, the user or another
 * job of its lane. It checks its own leases: when it starts, and again inside its transaction.
 */

/**
 * `interactive`: a read that something on screen waits for.
 * `background`: every other queued read and every queued write, one at a time.
 * `backgroundFirst`: a background job that goes ahead of the `background` jobs still waiting.
 */
export type CachePriority = 'interactive' | 'background' | 'backgroundFirst';

/** A new write waits for the reads already running, so this is how many reads it can wait for. */
const MAX_INTERACTIVE_READS = 16;

type Lane = { running: number; first: (() => void)[]; waiting: (() => void)[] };

/** First come, first served in each list, with at most `limit` running jobs per session. */
const createLane = (limit: number) => {
  const sessions = new Map<string, Lane>();
  return <T>(sessionId: string, run: () => Promise<T>, goFirst = false): Promise<T> => {
    const lane = sessions.get(sessionId) ?? { running: 0, first: [], waiting: [] };
    sessions.set(sessionId, lane);
    let turn = Promise.resolve();
    if (lane.running < limit) lane.running += 1;
    else turn = new Promise((start) => (goFirst ? lane.first : lane.waiting).push(start));
    // Even a free lane starts the job after the caller's turn, so a new batch can still fill.
    const result = turn.then(run);
    const release = () => {
      // Pass the slot on. The last job of a session leaves no entry behind.
      const next = lane.first.shift() ?? lane.waiting.shift();
      if (next) next();
      else if ((lane.running -= 1) === 0) sessions.delete(sessionId);
    };
    // Not inside the job: a caller awaiting `result` must continue before the next job starts.
    void result.then(release, release);
    return result;
  };
};

const lanes = { interactive: createLane(MAX_INTERACTIVE_READS), background: createLane(1) };

export const enqueueCacheWork = <T>(
  sessionId: string,
  priority: CachePriority,
  run: () => Promise<T>
): Promise<T> =>
  priority === 'interactive'
    ? lanes.interactive(sessionId, run)
    : lanes.background(sessionId, run, priority === 'backgroundFirst');
