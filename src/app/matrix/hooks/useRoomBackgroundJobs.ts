import type { Room } from 'matrix-js-sdk';
import { useAgentRoomState } from '../protocol/agentRoomState';
import {
  MINDROOM_BACKGROUND_JOBS_EVENT,
  selectBackgroundJobs,
} from '../protocol/backgroundJobsContract';

/**
 * The room's listed background jobs and its live inventory and work counts, read again only when
 * its agents' jobs state could have changed.
 */
export const useRoomBackgroundJobs = (room: Room) =>
  useAgentRoomState(room, MINDROOM_BACKGROUND_JOBS_EVENT, selectBackgroundJobs, {
    useRoomAwareTrust: true,
  });
