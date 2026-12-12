import { createContext } from 'react';

/** A virtualized timeline can keep the editor's row mounted until the editor closes. */
export const MediaEditRowRetention = createContext<
  ((eventId: string) => () => void) | undefined
>(undefined);
