import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { navigationRoomsAtom } from '../../matrix/state/archivedRooms';
import { sortRoomIdsByActivity, useRoomActivityListener } from '../room-nav/roomActivity';

const flatTree = { children: new Map<string, string[]>() };

/**
 * The IDs of the joined direct rooms the user has not archived: what Direct Messages lists, and
 * what the rail's Direct Messages button counts and marks read.
 */
export const useDirectRoomIds = (): string[] => {
  const roomIds = useAtomValue(navigationRoomsAtom);
  const directIds = useAtomValue(mDirectAtom);
  return useMemo(() => roomIds.filter((roomId) => directIds.has(roomId)), [roomIds, directIds]);
};

/**
 * The joined direct rooms the user has not archived, by latest message activity, including thread
 * replies. Live activity only re-renders the list when the order changes.
 */
export function useDirectRooms(): Room[] {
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
  useRoomActivityListener(
    [
      {
        recent: baseTop.length > 1,
        showTimes: false,
        baseTop,
        orderedTop,
        tree: flatTree,
        trackedRoomIds,
      },
    ],
    bumpActivity
  );

  return useMemo(
    () => orderedTop.flatMap((roomId) => client.getRoom(roomId) ?? []),
    [client, orderedTop]
  );
}
