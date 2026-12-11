import { useMemo } from 'react';
import { type MatrixEvent, type Room } from 'matrix-js-sdk';
import { StateEvent } from '../types/room';
import { useStateEvent } from './useStateEvent';

import { readRoomCreators } from '../protocol/roomCreators';

export const getRoomCreators = (createEvent: MatrixEvent): Set<string> =>
  readRoomCreators(createEvent.getContent(), createEvent.getSender());

/** The room's privileged creators, following its create event. */
export const useRoomCreators = (room: Room): Set<string> => {
  const event = useStateEvent(room, StateEvent.RoomCreate);
  return useMemo(() => (event ? getRoomCreators(event) : new Set<string>()), [event]);
};
