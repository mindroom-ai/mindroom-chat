import { createContext } from 'react';

/** A submitted edit can outlive its editor, but not the room or thread view that owns it. */
export const MediaEditScope = createContext<
  | {
      getSignal: () => AbortSignal | undefined;
      retainRow: (eventId: string) => () => void;
    }
  | undefined
>(undefined);
