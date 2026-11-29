import { useCallback, useMemo, useRef, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { useLoadedRoomMembers } from '../../matrix/hooks/useLoadedRoomMembers';
import type { ThreadRoomItem } from './roomCatalog';

const NO_ROOMS: readonly string[] = [];

/** Only rendered cards need profiles on first paint; the People picker can request the rest. */
export const useVisibleThreadMembers = ({
  mx,
  rooms,
  activeRoomIds,
  paused,
  hydrateForSearch,
}: {
  mx: MatrixClient;
  rooms: readonly ThreadRoomItem[];
  activeRoomIds: readonly string[];
  paused: boolean;
  hydrateForSearch: boolean;
}) => {
  const roomCounts = useRef(new Map<string, number>());
  const [mountedRoomIds, setMountedRoomIds] = useState<ReadonlySet<string>>(() => new Set());
  const published = useRef(mountedRoomIds);
  const queued = useRef(false);
  const onRoomMounted = useCallback((id: string) => {
    const counts = roomCounts.current;
    const publish = () => {
      if (queued.current) return;
      queued.current = true;
      // Wait for all card effects: a replacement card can keep the same room mounted.
      queueMicrotask(() => {
        queued.current = false;
        const prev = published.current;
        if (counts.size === prev.size && [...counts.keys()].every((key) => prev.has(key))) return;
        published.current = new Set(counts.keys());
        setMountedRoomIds(published.current);
      });
    };
    const count = counts.get(id) ?? 0;
    counts.set(id, count + 1);
    if (count === 0) publish();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = counts.get(id)! - 1;
      if (remaining > 0) counts.set(id, remaining);
      else {
        counts.delete(id);
        publish();
      }
    };
  }, []);
  const [hydratePeople, setHydratePeople] = useState(false);
  const hydratePeopleRooms = useCallback(() => setHydratePeople(true), []);
  const memberLookupRooms = useMemo(() => {
    const active = new Set(activeRoomIds);
    return [
      ...rooms.filter((item) => active.has(item.room.roomId)),
      ...rooms.filter((item) => !active.has(item.room.roomId)),
    ].map((item) => item.room);
  }, [activeRoomIds, rooms]);
  const ids = useMemo(() => {
    if (paused) return NO_ROOMS;
    if (hydrateForSearch) return activeRoomIds;
    const visibleIds = [...mountedRoomIds];
    return hydratePeople
      ? [...visibleIds, ...memberLookupRooms.map((room) => room.roomId)]
      : visibleIds;
  }, [activeRoomIds, hydrateForSearch, hydratePeople, memberLookupRooms, mountedRoomIds, paused]);
  const loadedMembersVersion = useLoadedRoomMembers(mx, ids);
  return { memberLookupRooms, hydratePeopleRooms, loadedMembersVersion, onRoomMounted };
};
