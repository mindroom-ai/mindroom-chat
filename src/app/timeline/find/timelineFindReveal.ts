import { createContext } from 'react';

export type FindRevealRequest = { eventId: string; nonce: number };

// The provider lives above virtual rows, so a request stays consumed even after a row remounts.
export const FindRevealContext = createContext<
  | {
      request: FindRevealRequest;
      consume: (request: FindRevealRequest) => boolean;
    }
  | undefined
>(undefined);
