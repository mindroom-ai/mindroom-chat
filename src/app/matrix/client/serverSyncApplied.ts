import { ClientEvent, SyncState, type MatrixClient, type SyncStateData } from 'matrix-js-sdk';
import { onClientClose } from './closeClient';

const applied = new WeakSet<MatrixClient>();

const isServerSync = (state: SyncState | null | undefined, data?: SyncStateData | null) =>
  state === SyncState.Syncing || (state === SyncState.Prepared && !data?.fromCache);

export const hasAppliedServerSync = (mx: MatrixClient) =>
  applied.has(mx) || isServerSync(mx.getSyncState?.(), mx.getSyncStateData?.());

/** Waits for the first applied server response, not for connection or saved sync replay. */
export const onServerSyncApplied = (mx: MatrixClient, notify?: () => void) => {
  const stop = () => mx.removeListener(ClientEvent.Sync, onSync);
  const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
    if (!applied.has(mx)) {
      if (!isServerSync(state, data ?? mx.getSyncStateData?.())) return;
      applied.add(mx);
    }
    unsubscribe();
    notify?.();
  };
  mx.on(ClientEvent.Sync, onSync);
  const unbindClose = onClientClose(mx, stop);
  const unsubscribe = () => {
    stop();
    unbindClose();
  };
  return unsubscribe;
};
