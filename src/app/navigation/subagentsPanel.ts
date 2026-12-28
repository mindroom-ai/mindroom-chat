import { useCallback } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { pendingRoomDestinationAtom } from './destinationContext';
import type { PanelMode } from '../ui/panels/roomPanels';

type Store = ReturnType<typeof useStore>;

/** The room with Sub-agents open and the run that a job asks it to show. */
export const subagentsPanelAtom = atom<{ roomId: string; run?: string } | undefined>(undefined);

/**
 * Opens the room's Sub-agents panel, as the header's toggle and a sub-agent job in the jobs bar do;
 * the room then closes its other panels by their rule (src/app/ui/panels/roomPanels.ts). Given the
 * conversation of the job's run, the room shows that conversation, whose runs alone the panel lists;
 * given its run too, the panel shows that run's sub-agent at that run, once it has it.
 */
export const openSubagentsPanel = (
  store: Store,
  roomId: string,
  threadId?: string | null,
  run?: string,
  mode?: PanelMode
): void =>
  store.set(pendingRoomDestinationAtom, {
    roomId,
    id: 'subagents',
    ...(threadId === undefined ? {} : { threadId }),
    ...(run === undefined ? {} : { request: run }),
    ...(mode === undefined ? {} : { mode }),
  });

/**
 * The conversation the room must show so that the panel, opened for `requested`, lists its runs:
 * none while it already does (the Classic view lists every run), else the requested thread's root
 * or `null` for the room's own timeline.
 */
export const conversationToShow = (
  requested: string | null | undefined,
  shown: string | undefined,
  classic: boolean
): string | null | undefined =>
  requested === undefined || classic || requested === (shown ?? null) ? undefined : requested;

/** Closes the room's Sub-agents panel; one open in another room stays. */
export const closeSubagentsPanel = (store: Store, roomId: string): void => {
  if (store.get(subagentsPanelAtom)?.roomId === roomId) store.set(subagentsPanelAtom, undefined);
};

/** Whether the room shows its Sub-agents panel, and the ways to open and close it there. */
export const useSubagentsPanel = (roomId: string) => {
  const store = useStore();
  const open = useAtomValue(subagentsPanelAtom)?.roomId === roomId;
  const show = useCallback(
    (mode?: PanelMode) => openSubagentsPanel(store, roomId, undefined, undefined, mode),
    [roomId, store]
  );
  const close = useCallback(() => closeSubagentsPanel(store, roomId), [roomId, store]);
  return { open, show, close };
};
