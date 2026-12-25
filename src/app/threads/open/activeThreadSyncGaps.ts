import { RoomEvent, type Room, type RoomEventHandlerMap } from 'matrix-js-sdk';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';

/** Explicit open boundary: conversions must finish before callers capture the live chain. */
export const flushThreadSyncGap = (
  thread: Thread | null | undefined,
  isCurrent: () => boolean = () => true
): Promise<void> | undefined => {
  const flush = (retryFailed: boolean): Promise<void> | undefined => {
    if (!isCurrent()) return undefined;
    const pending = thread?.flushPendingTimelineReset?.(retryFailed);
    // Drain newly queued resets, but a refused retry must wait for a new operation.
    return pending?.then(
      () => flush(false),
      (error: unknown) => {
        if (isCurrent()) {
          // eslint-disable-next-line no-console
          console.warn('[thread-sync-gap] token conversion failed', error);
        }
        throw error;
      }
    );
  };
  return flush(true);
};

/** Subscribe only for the selected thread; room reset events precede the SDK's thread loop. */
export const observeActiveThreadSyncGaps = (
  room: Room,
  thread: Thread,
  onChanged: (converted: boolean) => void
): (() => void) => {
  let alive = true;
  let queued = false;
  const refresh = () => {
    if (queued || !alive) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      void flushThreadSyncGap(thread, () => alive)?.then(
        () => {
          if (alive) onChanged(true);
        },
        () => {
          if (alive) onChanged(false);
        }
      );
    });
  };
  const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
    if (!timelineSet.thread) refresh();
  };
  room.on(RoomEvent.TimelineReset, onReset);
  refresh();
  return () => {
    alive = false;
    room.removeListener(RoomEvent.TimelineReset, onReset);
  };
};
