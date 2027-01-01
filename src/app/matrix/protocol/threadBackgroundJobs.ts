import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { agentRoomState } from './agentRoomState';
import {
  MINDROOM_BACKGROUND_JOBS_EVENT,
  selectBackgroundJobs,
  type BackgroundJob,
} from './backgroundJobsContract';

export type ThreadBackgroundState = { hasBackgroundJob: boolean; hasBackgroundApproval: boolean };

/** One pass over published live jobs, never assign room-wide jobs to a thread. */
export const indexThreadBackgroundJobs = (
  jobs: readonly BackgroundJob[]
): Map<string, ThreadBackgroundState> => {
  const result = new Map<string, ThreadBackgroundState>();
  for (const job of jobs) {
    if (!job.threadId) continue;
    const state = result.get(job.threadId) ?? {
      hasBackgroundJob: false,
      hasBackgroundApproval: false,
    };
    if (job.status === 'awaiting_approval') state.hasBackgroundApproval = true;
    else if (job.service !== true) state.hasBackgroundJob = true;
    result.set(job.threadId, state);
  }
  return result;
};

const cache = new WeakMap<
  Room,
  { events: MatrixEvent[]; contents: unknown[]; states: Map<string, ThreadBackgroundState> }
>();
/** Reuse the per-room join across cross-room entries; stream edits do not rescan jobs. */
export function roomThreadBackgroundJobs(room: Room): Map<string, ThreadBackgroundState>;
export function roomThreadBackgroundJobs(
  room: Room,
  peek: boolean
): Map<string, ThreadBackgroundState> | undefined;
export function roomThreadBackgroundJobs(room: Room, peek = false) {
  const events = agentRoomState(room, MINDROOM_BACKGROUND_JOBS_EVENT, {
    useRoomAwareTrust: true,
    cacheTrustBinding: !peek,
  });
  const contents = events.map((event) => (event.isRedacted() ? null : event.getContent()));
  const previous = cache.get(room);
  if (
    previous &&
    previous.events.length === events.length &&
    events.every((event, i) => event === previous.events[i] && contents[i] === previous.contents[i])
  )
    return previous.states;
  if (peek) return undefined;
  const states = indexThreadBackgroundJobs(selectBackgroundJobs(events).jobs);
  cache.set(room, { events, contents, states });
  return states;
}
