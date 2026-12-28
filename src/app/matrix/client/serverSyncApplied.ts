import { ClientEvent, SyncState, type MatrixClient, type SyncStateData } from 'matrix-js-sdk';
import { onClientClose } from './closeClient';

const applied = new WeakSet<MatrixClient>();

const isServerSync = (state: SyncState | null | undefined, data?: SyncStateData | null) =>
  state === SyncState.Syncing || (state === SyncState.Prepared && !data?.fromCache);

export const hasAppliedServerSync = (mx: MatrixClient) => {
  if (applied.has(mx)) return true;
  const state = mx.getSyncState();
  return isServerSync(state, state === SyncState.Prepared ? mx.getSyncStateData() : undefined);
};

/** Waits for the first applied server response, not for connection or saved sync replay. */
export const onServerSyncApplied = (mx: MatrixClient, notify?: () => void) => {
  const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
    if (!isServerSync(state, data)) return;
    applied.add(mx);
    stop();
    notify?.();
  };
  const stop = () => {
    mx.removeListener(ClientEvent.Sync, onSync);
    unbindClose();
  };
  mx.on(ClientEvent.Sync, onSync);
  const unbindClose = onClientClose(mx, () => mx.removeListener(ClientEvent.Sync, onSync));
  return stop;
};
