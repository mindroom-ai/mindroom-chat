import { createContext, useLayoutEffect, useMemo, useRef } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { isClientClosed, onClientClose } from '../../matrix/client/closeClient';

type Scope = {
  beginSave: (eventId: string) => { signal: AbortSignal; finish: () => void };
  retainRow: (eventId: string) => () => void;
};

/** A submitted edit can outlive its editor, but not its client or room/thread view. */
export const MediaEditScope = createContext<Scope | undefined>(undefined);

export function useMediaEditScope(
  mx: MatrixClient,
  room: Room | undefined,
  threadId: string | undefined,
  retainRow: Scope['retainRow']
): Scope {
  const view = useRef<Map<string, AbortController> | undefined>(undefined);
  useLayoutEffect(() => {
    if (isClientClosed(mx)) {
      view.current = undefined;
      return undefined;
    }
    const saves = new Map<string, AbortController>();
    view.current = saves;
    const abortAll = () => {
      if (view.current === saves) view.current = undefined;
      for (const save of saves.values()) save.abort();
      saves.clear();
    };
    const unsubscribe = onClientClose(mx, abortAll);
    return () => {
      unsubscribe();
      abortAll();
    };
  }, [mx, room, threadId]);

  return useMemo(
    () => ({
      retainRow,
      beginSave: (eventId: string) => {
        const saves = view.current;
        const save = new AbortController();
        if (saves && !isClientClosed(mx)) {
          saves.get(eventId)?.abort();
          saves.set(eventId, save);
        } else {
          save.abort();
        }
        return {
          signal: save.signal,
          finish: () => {
            if (saves?.get(eventId) === save) saves.delete(eventId);
          },
        };
      },
    }),
    [mx, retainRow]
  );
}
