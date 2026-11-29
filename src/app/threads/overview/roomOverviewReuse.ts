import { useLayoutEffect, useMemo, useReducer } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import {
  createThreadRecordChanges,
  markThreadRecordChange,
} from '../../event-store/threads/threadRecord';
import { listenThreadOverview, type ThreadOverviewRefresh } from './threadOverviewRefreshCounter';
import type { ThreadIndexRecordMaps } from './threadIndexRecords';

type OverviewCache = {
  baseRecordMaps?: ThreadIndexRecordMaps;
  threadUnreads?: ReadonlyMap<string, boolean>;
};

const createRoomOverviewReuse = (room: Room, paused: { current: boolean }) => {
  const overviewChanges = createThreadRecordChanges();
  const reuseCacheRef: { current: OverviewCache } = { current: {} };
  const listeners = new Set<() => void>();
  let count = 0;
  const publish = () => {
    if (!paused.current) listeners.forEach((listener) => listener());
  };
  return {
    overviewChanges,
    reuseCacheRef,
    getCounter: () => count,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listen: () =>
      listenThreadOverview(room, overviewChanges, () => {
        count += 1;
        publish();
      }),
    setOverviewRefreshCounter: ((next) => {
      markThreadRecordChange(overviewChanges);
      count = typeof next === 'function' ? next(count) : next;
      publish();
    }) satisfies ThreadOverviewRefresh['setOverviewRefreshCounter'],
    // The navigation render itself will read the next count; no second notification is needed.
    markThreadChanged(id: string) {
      markThreadRecordChange(overviewChanges, id);
      count += 1;
    },
  };
};

export type RoomOverviewReuse = ReturnType<typeof createRoomOverviewReuse>;

/** The room's listener and committed builds outlive its collapsible conversation surface. */
export const useRoomOverviewReuse = (room: Room, enabled: boolean, paused: boolean) => {
  const panePaused = usePanePaused();
  const pausedRef = useLatestRef(paused || panePaused);
  const reuse = useMemo(
    () => (enabled ? createRoomOverviewReuse(room, pausedRef) : undefined),
    [room, enabled, pausedRef]
  );
  useLayoutEffect(() => {
    if (!reuse) return undefined;
    const stop = reuse.listen();
    return () => {
      stop();
      reuse.reuseCacheRef.current = {};
    };
  }, [reuse]);
  return reuse;
};

/** Only the surface subscribes to live refreshes, not the surrounding page or thread. */
export const useReusedRoomOverview = (
  reuse: RoomOverviewReuse | undefined
): ThreadOverviewRefresh | undefined => {
  const [, refresh] = useReducer((version: number) => version + 1, 0);
  const count = reuse?.getCounter() ?? 0;
  const rendered = useLatestRef(count);
  useLayoutEffect(() => {
    if (!reuse) return undefined;
    const stop = reuse.subscribe(refresh);
    if (reuse.getCounter() !== rendered.current) refresh();
    return stop;
  }, [reuse, rendered]);
  return (
    reuse && {
      overviewRefreshCounter: count,
      overviewChanges: reuse.overviewChanges,
      setOverviewRefreshCounter: reuse.setOverviewRefreshCounter,
    }
  );
};
