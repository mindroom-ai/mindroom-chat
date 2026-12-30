import { useEffect, useReducer } from 'react';
import { MatrixEventEvent, RelationType, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { onSyncedEdit } from '../matrix/client/syncedEdits';
import { useLatestRef } from '../lib/hooks/useLatestRef';

/** An edit can arrive or decrypt without replacing a mounted event (e.g. cached history). */
export const useQuietFoldRevision = (
  mx: MatrixClient,
  roomId: string,
  events: MatrixEvent[],
  enabled = true
) => {
  const eventsRef = useLatestRef(events);
  const [revision, refresh] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!enabled) return undefined;
    const changed = (event: MatrixEvent, target = event.getId()) => {
      if (
        event.getRoomId() === roomId &&
        target &&
        eventsRef.current.some((row) => row.getId() === target)
      )
        refresh();
    };
    const onDecrypted = (event: MatrixEvent) => {
      changed(
        event,
        event.isRelation(RelationType.Replace) ? event.getAssociatedId() : event.getId()
      );
    };
    const onReplaced = (event: MatrixEvent) => changed(event);
    mx.on(MatrixEventEvent.Replaced, onReplaced);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    const stop = onSyncedEdit((client, event, target) => {
      if (client === mx) changed(event, target);
    });
    return () => {
      mx.removeListener(MatrixEventEvent.Replaced, onReplaced);
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      stop();
    };
  }, [enabled, eventsRef, mx, roomId]);
  return revision;
};
