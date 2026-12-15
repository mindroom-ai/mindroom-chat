import { useMemo, useReducer, useRef } from 'react';
import { useAtomValue } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { navigationRoomsAtom } from '../../matrix/state/archivedRooms';
import { sortRoomIdsByActivity, useRoomActivityListener } from '../room-nav/roomActivity';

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
 * The joined direct rooms the user has not archived, by latest activity. A new message that
 * moves its conversation re-renders the list; messages that keep the order (a streamed reply's
 * edits in the top conversation) do not. The returned array stays referentially stable across
 * unrelated renders while membership and order are unchanged.
 */
export function useDirectRooms(): Room[] {
  const client = useMatrixClient();
  const roomIds = useDirectRoomIds();
  const [orderVersion, resort] = useReducer((count: number) => count + 1, 0);

  const directs = useMemo(
    () => roomIds.filter((roomId) => client.getRoom(roomId)),
    [client, roomIds]
  );
  const trackedRoomIds = useMemo(() => new Set(directs), [directs]);
  const shown = useRef<{ directs: string[]; ordered: string[] }>(undefined);
  const ordered = useMemo(() => {
    void orderVersion;
    const previous = shown.current;
    // Live ties keep the order that is already displayed.
    return sortRoomIdsByActivity(
      client,
      previous?.directs === directs ? previous.ordered : directs
    );
  }, [client, directs, orderVersion]);
  shown.current = { directs, ordered };

  useRoomActivityListener(
    [
      {
        recent: ordered.length > 1,
        showTimes: false,
        baseTop: ordered,
        orderedTop: ordered,
        trackedRoomIds,
      },
    ],
    resort
  );
  return useMemo(
    () => ordered.map((roomId) => client.getRoom(roomId)).filter((room) => room !== null),
    [client, ordered]
  );
}
