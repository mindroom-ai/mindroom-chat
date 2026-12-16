import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { liveSilentRunFold, type LiveSilentRunFold } from './membershipFolds';
import { SilentRunLiveCard } from './SilentRunLiveCard';
import { useRunningSilentRuns } from './silentRunPresentation';

type Props = { room: Room; events: readonly MatrixEvent[] };

export function RoomLiveRunCards({ folds }: { folds: readonly LiveSilentRunFold[] }) {
  return folds.map((fold) => <SilentRunLiveCard key={fold.key} fold={fold} />);
}

/** Room-scoped progress for surfaces whose rows only represent threads. */
export function RoomLiveRuns({ room, events }: Props) {
  const runs = useRunningSilentRuns(room, events, null);
  return <RoomLiveRunCards folds={runs.map((run) => liveSilentRunFold(run, room))} />;
}
