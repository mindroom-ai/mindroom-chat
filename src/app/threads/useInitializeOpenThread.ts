import { useEffect } from 'react';
import { ClientEvent, SyncState, ThreadEvent, type Room, type Thread } from 'matrix-js-sdk';

/**
 * A new thread has no SDK model until its first reply. Initialize the model when it appears so
 * edits aren't held back even if there is no thread card or sidebar row to initialize it.
 */
export const useInitializeOpenThread = (room: Room | undefined, threadId: string | undefined) => {
  useEffect(() => {
    if (!room || !threadId) return undefined;
    const initialize = (thread: Thread | null | undefined) => {
      if (thread?.id === threadId) void thread.initialize()?.catch(() => undefined);
    };
    const onSync = (state: SyncState, previous: SyncState | null) => {
      // An offline open may have no visible thread card to retry initialization.
      if (state === SyncState.Syncing && previous !== SyncState.Syncing)
        initialize(room.getThread(threadId));
    };
    initialize(room.getThread(threadId));
    room.on(ThreadEvent.New, initialize);
    room.client?.on?.(ClientEvent.Sync, onSync);
    return () => {
      room.removeListener(ThreadEvent.New, initialize);
      room.client?.removeListener?.(ClientEvent.Sync, onSync);
    };
  }, [room, threadId]);
};
