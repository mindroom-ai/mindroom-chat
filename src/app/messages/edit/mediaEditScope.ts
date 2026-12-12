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
  const view = useRef<{ controller: AbortController; saves: Map<string, AbortController> }>(
    undefined
  );
  useLayoutEffect(() => {
    const controller = new AbortController();
    const saves = new Map<string, AbortController>();
    view.current = { controller, saves };
    return () => {
      controller.abort();
      for (const save of saves.values()) save.abort();
      saves.clear();
    };
  }, [mx, room, threadId]);

  return useMemo(
    () => ({
      retainRow,
      beginSave: (eventId: string) => {
        const owner = view.current;
        const save = new AbortController();
        if (owner && !owner.controller.signal.aborted) {
          owner.saves.get(eventId)?.abort();
          owner.saves.set(eventId, save);
        } else {
          save.abort();
        }
        return {
          signal: save.signal,
          finish: () => {
            if (owner?.saves.get(eventId) === save) owner.saves.delete(eventId);
          },
        };
      },
    }),
    [retainRow]
  );
}
