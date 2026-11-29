import { useEffect, useRef, useState } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';

const MAX_PARALLEL = 4;
const COALESCE_MS = 250;
type Load = { room: Room; listeners: Set<() => void>; running: boolean };
type Queue = { loads: Map<string, Load>; active: number };
const queues = new WeakMap<MatrixClient, Queue>();

const drain = (queue: Queue): void => {
  for (const [id, load] of queue.loads) {
    if (queue.active >= MAX_PARALLEL) break;
    if (load.running) continue;
    load.running = true;
    queue.active += 1;
    const finish = () => {
      queue.active -= 1;
      queue.loads.delete(id);
      drain(queue);
    };
    void Promise.resolve()
      .then(() => load.room.loadMembersIfNeeded())
      .then(() => load.listeners.forEach((listener) => listener()))
      .catch((error: unknown) => {
        logger.warn('[useLoadedRoomMembers] Failed to load room members', error);
      })
      .finally(finish);
  }
};

/** Hydrates lazy-loaded members in request order, sharing four lanes across each client. */
export const useLoadedRoomMembers = (mx: MatrixClient, roomIds: readonly string[]): number => {
  const [version, setVersion] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const key = [...new Set(roomIds)].join('\0');

  useEffect(() => () => clearTimeout(timer.current), [mx]);
  useEffect(() => {
    if (!key) return undefined;
    let queue = queues.get(mx);
    if (!queue) queues.set(mx, (queue = { loads: new Map(), active: 0 }));
    const requested: Load[] = [];
    const loaded = () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        timer.current = undefined;
        setVersion((count) => count + 1);
      }, COALESCE_MS);
    };
    for (const id of key.split('\0')) {
      let load = queue.loads.get(id);
      if (!load) {
        const room = mx.getRoom(id);
        if (!room || room.membersLoaded?.()) continue;
        if (typeof room.loadMembersIfNeeded !== 'function') continue;
        queue.loads.set(id, (load = { room, listeners: new Set(), running: false }));
      }
      load.listeners.add(loaded);
      requested.push(load);
    }
    drain(queue);
    return () => {
      requested.forEach((load) => {
        load.listeners.delete(loaded);
        if (!load.running && load.listeners.size === 0) queue.loads.delete(load.room.roomId);
      });
    };
  }, [key, mx]);

  return version;
};
