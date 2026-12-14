import { createContext } from 'react';

export type InRoomEventRoute = { roomId: string; eventId: string };

/** The room timeline's settled permalink, while that route is still active. */
export const InRoomEventRouteContext = createContext<
  ((route: InRoomEventRoute | undefined) => void) | undefined
>(undefined);
