import { useEffect, useRef } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import type { SyncEngine } from '../engine/types';
import { resolveThreadReceiptTargets } from './resolveThreadReceiptTargets';

type Job = readonly [Room, string, ReadonlySet<string>];

export const useResolveThreadReceiptTargets = (
  engine: SyncEngine | undefined,
  scope: object,
  jobs: readonly Job[] | undefined
) => {
  const latest = useLatestRef(jobs);
  const key = jobs
    ?.map(([room, id, ids]) => JSON.stringify([room.roomId, id, [...ids].sort()]))
    .sort()
    .join('\n');
  const owner = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    if (!engine) return undefined;
    const controller = new AbortController();
    owner.current = controller;
    return () => controller.abort();
  }, [engine, scope]);

  // A change to the remaining jobs should not cancel unrelated requests in the same view.
  useEffect(() => {
    const signal = owner.current?.signal;
    if (!engine || !key || !signal) return;
    for (const [room, id, targets] of latest.current ?? [])
      resolveThreadReceiptTargets(engine, room, id, targets, signal);
  }, [engine, key, latest, scope]);
};
