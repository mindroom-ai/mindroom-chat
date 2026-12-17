import { createContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { isClientClosed, onClientClose } from '../../matrix/client/closeClient';

type Scope = {
  beginSave: (eventId: string) => { signal: AbortSignal; finish: () => void };
  retainRow: (eventId: string) => () => void;
};

/** A submitted edit can outlive its editor, but not its client or room/thread view. */
export const MediaEditScope = createContext<Scope | undefined>(undefined);

/** Whether leaving the header's timeline would discard an editor or interrupt a save. */
export const TimelineEditInProgress = createContext(false);

export function useMediaEditScope(
  mx: MatrixClient,
  room: Room | undefined,
  threadId: string | undefined,
  retainRow: Scope['retainRow']
) {
  const view = useRef<Map<string, AbortController> | undefined>(undefined);
  const [hasPendingSaves, setHasPendingSaves] = useState(false);
  useLayoutEffect(() => {
    if (isClientClosed(mx)) {
      view.current = undefined;
      return undefined;
    }
    const saves = new Map<string, AbortController>();
    view.current = saves;
    const abortAll = () => {
      if (view.current === saves) {
        view.current = undefined;
        if (saves.size) setHasPendingSaves(false);
      }
      for (const save of saves.values()) save.abort();
      saves.clear();
    };
    const unsubscribe = onClientClose(mx, abortAll);
    return () => {
      unsubscribe();
      abortAll();
    };
  }, [mx, room, threadId]);

  const scope = useMemo<Scope>(
    () => ({
      retainRow,
      beginSave: (eventId: string) => {
        const saves = view.current;
        const save = new AbortController();
        if (saves && !isClientClosed(mx)) {
          saves.get(eventId)?.abort();
          saves.set(eventId, save);
          setHasPendingSaves(true);
        } else {
          save.abort();
        }
        return {
          signal: save.signal,
          finish: () => {
            if (saves?.get(eventId) !== save) return;
            saves.delete(eventId);
            if (view.current === saves && !saves.size) setHasPendingSaves(false);
          },
        };
      },
    }),
    [mx, retainRow]
  );
  return { scope, hasPendingSaves };
}
