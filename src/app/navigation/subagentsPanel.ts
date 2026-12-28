import { useCallback } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { openJobPanel } from './destinationContext';
import type { PanelMode } from '../ui/panels/roomPanels';

/** The room with Sub-agents open and the run that a job asks it to show. */
export const subagentsPanelAtom = atom<{ roomId: string; run?: string } | undefined>(undefined);

/** Whether the room shows its Sub-agents panel, and the ways to open and close it there. */
export const useSubagentsPanel = (roomId: string) => {
  const store = useStore();
  const open = useAtomValue(subagentsPanelAtom)?.roomId === roomId;
  const show = useCallback(
    (mode?: PanelMode) => openJobPanel(store, 'subagents', roomId, undefined, undefined, mode),
    [roomId, store]
  );
  const close = useCallback(() => {
    if (store.get(subagentsPanelAtom)?.roomId === roomId) store.set(subagentsPanelAtom, undefined);
  }, [roomId, store]);
  return { open, show, close };
};
