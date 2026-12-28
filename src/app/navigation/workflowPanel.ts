import type { useStore } from 'jotai';
import type { PanelMode } from '../ui/panels/roomPanels';
import { pendingRoomDestinationAtom } from './destinationContext';

type Store = ReturnType<typeof useStore>;
export const openWorkflowRunPanel = (
  store: Store,
  roomId: string,
  run: string,
  threadId?: string | null,
  mode?: PanelMode
): void =>
  store.set(pendingRoomDestinationAtom, {
    roomId,
    id: 'workflow',
    request: run,
    ...(threadId === undefined ? {} : { threadId }),
    ...(mode === undefined ? {} : { mode }),
  });
