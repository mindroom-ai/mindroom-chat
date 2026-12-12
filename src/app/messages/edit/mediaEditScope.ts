import { createContext, useLayoutEffect, useMemo, useRef } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';

type Scope = {
  beginSave: (eventId: string) => { signal: AbortSignal; finish: () => void };
  retainRow: (eventId: string) => () => void;
};

/** A submitted edit can outlive its editor, but not the room or thread view that owns it. */
export const MediaEditScope = createContext<Scope | undefined>(undefined);

export function useMediaEditScope(
  mx: MatrixClient,
  room: Room | undefined,
  threadId: string | undefined,
  retainRow: Scope['retainRow']
): Scope {
  const view = useRef<Map<string, AbortController> | undefined>(undefined);
  useLayoutEffect(() => {
    const saves = new Map<string, AbortController>();
    view.current = saves;
    return () => {
      view.current = undefined;
      for (const save of saves.values()) save.abort();
      saves.clear();
    };
  }, [mx, room, threadId]);

  return useMemo(
    () => ({
      retainRow,
      beginSave: (eventId: string) => {
        const saves = view.current;
        const save = new AbortController();
        if (saves) {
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
    [retainRow]
  );
}
