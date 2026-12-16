import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import { liveSilentRunFold } from './membershipFolds';
import { SilentRunLiveCard } from './SilentRunLiveCard';
import { useRoomRunningSilentRuns } from './silentRunPresentation';

type Props = { room: Room; events: readonly MatrixEvent[] };

function LoadedRoomLiveRuns({ room, events }: Props) {
  return useRoomRunningSilentRuns(room, events).map((run) => (
    <SilentRunLiveCard key={run.id} fold={liveSilentRunFold(run, room)} />
  ));
}

/** Room-scoped progress for surfaces whose rows only represent threads. */
export function RoomLiveRuns({ room, events }: Props) {
  return events.some((event) => event.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE) ? (
    <LoadedRoomLiveRuns room={room} events={events} />
  ) : null;
}
