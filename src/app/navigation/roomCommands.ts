import type { DestinationBinding } from '../destinations/destinationRegistry';
import { useEffect, useRef } from 'react';
import type { IconSrc } from 'folds';
import type { ShortcutId } from '../shortcuts/shortcuts';

/** An action for the open room, which the command palette offers. */
export type RoomCommand = {
  id: string;
  destination: DestinationBinding;
  label: string;
  icon: IconSrc;
  /** For a toggle: whether it is on. */
  pressed?: boolean;
  shortcut?: ShortcutId;
  keywords?: readonly string[];
  /** Do not run a replacement callback if this command was offered for another target. */
  requiresSameRun?: boolean;
  run: () => void;
};

type CommandsRef = { current: readonly RoomCommand[] };

const NONE: readonly RoomCommand[] = [];
const offered: CommandsRef[] = [];

/**
 * Offers `commands` while the calling component is mounted and `enabled`; the one mounted last is
 * the one read.
 */
export const useRoomCommands = (commands: readonly RoomCommand[], enabled = true): void => {
  const ref = useRef(commands);
  ref.current = commands;
  useEffect(() => {
    if (!enabled) return undefined;
    offered.push(ref);
    return () => {
      const index = offered.indexOf(ref);
      if (index >= 0) offered.splice(index, 1);
    };
  }, [enabled]);
};

/** The commands of the room header on screen now; none without one. */
export const getRoomCommands = (): readonly RoomCommand[] => offered.at(-1)?.current ?? NONE;
