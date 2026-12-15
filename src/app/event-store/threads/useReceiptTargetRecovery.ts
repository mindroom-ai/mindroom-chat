import { useEffect, useMemo, useReducer } from 'react';
import { ClientEvent, SyncState, type Room } from 'matrix-js-sdk';
import type { SyncEngine } from '../engine/types';
import {
  isReceiptTargetPending,
  onReceiptTargetSettled,
  resolveThreadReceiptTargets,
} from './resolveThreadReceiptTargets';

type Job = readonly [room: Room, threadId: string, targets: ReadonlySet<string>];

export const useReceiptTargetRecovery = (engine: SyncEngine | undefined, scope: object) => {
  const enabled = !!engine?.scheduler;
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const [sync, reconnect] = useReducer((n: number) => n + 1, 0);
  const recovery = useMemo(() => {
    let owner: AbortController | undefined;
    return {
      pending: (room: Room, id: string, targets: ReadonlySet<string>) =>
        enabled &&
        [...targets].some((target) => isReceiptTargetPending(room, id, target, owner?.signal)),
      resolve(jobs: readonly Job[] | undefined) {
        if (!enabled || !engine || !jobs?.length) return;
        owner ??= new AbortController();
        for (const [room, id, targets] of jobs)
          resolveThreadReceiptTargets(engine, room, id, targets, owner.signal);
      },
      stop() {
        owner?.abort();
        owner = undefined;
      },
    };
    // Room/view changes and reconnects start a new attempt scope, not ordinary renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, engine, scope, sync]);
  useEffect(() => {
    if (!enabled || !engine) return undefined;
    const { mx } = engine;
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (
        (state === SyncState.Syncing || state === SyncState.Prepared) &&
        previous !== SyncState.Syncing &&
        previous !== SyncState.Prepared
      )
        reconnect();
    };
    mx.on(ClientEvent.Sync, onSync);
    const stop = onReceiptTargetSettled(refresh);
    return () => {
      stop();
      mx.removeListener(ClientEvent.Sync, onSync);
      recovery.stop();
    };
  }, [enabled, engine, recovery]);
  return { recovery, revision };
};
