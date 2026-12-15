import { useEffect } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import type { SyncEngine } from '../engine/types';
import { resolveThreadReceiptTargets } from './resolveThreadReceiptTargets';

type Job = readonly [Room, string, ReadonlySet<string>];

export const useResolveThreadReceiptTargets = (
  engine: SyncEngine | undefined,
  jobs: readonly Job[] | undefined
) => {
  const latest = useLatestRef(jobs);
  const key = jobs
    ?.map(([room, id, ids]) => JSON.stringify([room.roomId, id, [...ids].sort()]))
    .sort()
    .join('\n');
  useEffect(() => {
    if (!engine || !key) return;
    for (const [room, id, targets] of latest.current ?? [])
      resolveThreadReceiptTargets(engine, room, id, targets);
  }, [engine, key, latest]);
};
