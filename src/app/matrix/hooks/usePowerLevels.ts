import { createContext, useContext, useMemo } from 'react';
import { type MatrixEvent, type Room } from 'matrix-js-sdk';
import { StateEvent } from '../types/room';
import { useStateEvent } from './useStateEvent';

import { parsePowerLevels, type IPowerLevels } from '../protocol/powerLevels';

export {
  MODERATOR_LEVEL,
  readPowerLevel,
  type IPowerLevels,
  type PowerLevelAction,
} from '../protocol/powerLevels';

export const getPowersLevelFromMatrixEvent = (event?: MatrixEvent | null): IPowerLevels =>
  parsePowerLevels(event?.getContent());

/** The room's power levels, following `m.room.power_levels` changes. */
export const usePowerLevels = (room: Room): IPowerLevels => {
  const event = useStateEvent(room, StateEvent.RoomPowerLevels);
  const redacted = event?.isRedacted?.();
  return useMemo(() => {
    void redacted;
    return getPowersLevelFromMatrixEvent(event);
  }, [event, redacted]);
};

const PowerLevelsContext = createContext<IPowerLevels | undefined>(undefined);

/** Shares one room's power levels with everything rendered inside that room. */
export const PowerLevelsContextProvider = PowerLevelsContext;

/** The power levels of the surrounding `PowerLevelsContextProvider`. */
export const usePowerLevelsContext = (): IPowerLevels => {
  const powerLevels = useContext(PowerLevelsContext);
  if (!powerLevels) throw new Error('Power levels are not provided!');
  return powerLevels;
};
