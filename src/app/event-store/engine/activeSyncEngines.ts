import type { MatrixClient } from 'matrix-js-sdk';

export const activeSyncEngines = new WeakMap<
  MatrixClient,
  { stop: () => void; observeRecallLoss?: (roomId: string, generation: string) => void }
>();

export const noteRecallMembershipLoss = (mx: MatrixClient, roomId: string, generation: string) =>
  activeSyncEngines.get(mx)?.observeRecallLoss?.(roomId, generation);
