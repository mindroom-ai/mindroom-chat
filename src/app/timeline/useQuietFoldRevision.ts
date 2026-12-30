import { useEffect, useReducer } from 'react';
import { MatrixEventEvent, RelationType, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { onSyncedEdit } from '../matrix/client/syncedEdits';
import { subscribeLongTextHydration } from '../matrix/protocol/longText';
import { useLatestRef } from '../lib/hooks/useLatestRef';

/** Edits and hydrated sidecars can change the displayed revision without replacing a row. */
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
    const stopHydration = subscribeLongTextHydration(mx, refresh);
    return () => {
      mx.removeListener(MatrixEventEvent.Replaced, onReplaced);
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      stop();
      stopHydration();
    };
  }, [enabled, eventsRef, mx, roomId]);
  return revision;
};
