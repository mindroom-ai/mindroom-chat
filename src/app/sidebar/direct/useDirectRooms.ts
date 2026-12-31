import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { navigationRoomsAtom } from '../../matrix/state/archivedRooms';
import {
  getRoomActivityTimestamp,
  sortRoomIdsByActivity,
  useRoomActivityListener,
} from '../room-nav/roomActivity';

/**
 * The IDs of the joined direct rooms the user has not archived: what Direct Messages lists, and
 * what the rail's Direct Messages button counts and marks read.
 */
export const useDirectRoomIds = (): string[] => {
  const roomIds = useAtomValue(navigationRoomsAtom);
  const directIds = useAtomValue(mDirectAtom);
  return useMemo(() => roomIds.filter((roomId) => directIds.has(roomId)), [roomIds, directIds]);
};

const messageRanksChanged = (
  client: MatrixClient,
  roomIds: readonly string[],
  previous: ReadonlyMap<string, number>
): boolean => {
  let oldTime = Infinity;
  let newTime = Infinity;
  return roomIds.some((id) => {
    const before = previous.get(id) ?? 0;
    const after = getRoomActivityTimestamp(client.getRoom(id));
    const order = Math.sign(oldTime - before);
    // Even if a tied group stays tied, its new time can affect Home's last-used tie-break.
    const changed = order !== Math.sign(newTime - after) || (order === 0 && before !== after);
    oldTime = before;
    newTime = after;
    return changed;
  });
};

/**
 * The joined direct rooms the user has not archived, by latest message activity, including thread
 * replies. Direct re-renders only when the order changes. Home follows timestamp ties too,
 * because its agent list can reorder even when Direct does not.
 */
export function useDirectRooms({ trackMessageTies = false } = {}): Room[] {
  const client = useMatrixClient();
  const roomIds = useDirectRoomIds();
  const [activityVersion, bumpActivity] = useForceUpdate();
  const baseTop = useMemo(
    () => roomIds.filter((roomId) => client.getRoom(roomId)),
    [client, roomIds]
  );
  const trackedRoomIds = useMemo(() => new Set(baseTop), [baseTop]);
  const orderedTop = useMemo(() => {
    void activityVersion;
    return sortRoomIdsByActivity(client, baseTop);
  }, [client, baseTop, activityVersion]);
  const messageTimestamps = useMemo(
    () =>
      trackMessageTies && orderedTop.length > 1
        ? new Map(orderedTop.map((id) => [id, getRoomActivityTimestamp(client.getRoom(id))]))
        : undefined,
    [client, orderedTop, trackMessageTies]
  );
  useRoomActivityListener(
    [
      {
        recent: baseTop.length > 1,
        // Receive activity even when Direct's order is unchanged, for Home's tie-breaks.
        showTimes: messageTimestamps !== undefined,
        baseTop,
        orderedTop,
        trackedRoomIds,
      },
    ],
    () => {
      if (!messageTimestamps || messageRanksChanged(client, orderedTop, messageTimestamps)) {
        bumpActivity();
      }
    },
    { threadRoomIds: trackedRoomIds }
  );

  return useMemo(
    () => orderedTop.flatMap((roomId) => client.getRoom(roomId) ?? []),
    [client, orderedTop]
  );
}
