import { useEffect, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { hasAppliedServerSync, onServerSyncApplied } from '../client/serverSyncApplied';

/**
 * Turns true once the client has applied its first sync from the server, and stays true. A
 * client that starts from its store is ready before that, but the first sync then catches up on
 * everything since the store was last saved, delivered as live events: what came while the app
 * was closed, and what this device already announced before a reload.
 */
export const useServerSyncApplied = (client: MatrixClient): boolean => {
  const [, render] = useState<MatrixClient>();
  const applied = hasAppliedServerSync(client);
  useEffect(() => {
    if (applied) return undefined;
    if (hasAppliedServerSync(client)) render(client);
    else return onServerSyncApplied(client, () => render(client));
    return undefined;
  }, [applied, client]);
  return applied;
};
