import { atom, type createStore, useStore } from 'jotai';
import { createContext, useContext } from 'react';
import type { PanelMode } from '../ui/panels/roomPanels';
import { readDestinationVisit } from '../routes/historyStack';
import type {
  DestinationError,
  DestinationRequest,
  ResolvedDestination,
} from '../destinations/destinationRegistry';

/** There is only one pending room handoff, including existing SDK panel payloads. */
export type PendingRoomDestination = { roomId: string } & (
  | {
      threadId?: string;
      visitId: string;
      destination: ResolvedDestination;
      request: DestinationRequest;
    }
  | { threadId?: string | null; id: string; request?: unknown; mode?: PanelMode }
);
export const pendingRoomDestinationAtom = atom<PendingRoomDestination | undefined>(undefined);
export const destinationNoticeAtom = atom<DestinationError | undefined>(undefined);

type JobPanelId = 'subagents' | 'workflow';

export const openJobPanel = (
  store: ReturnType<typeof createStore>,
  id: JobPanelId,
  roomId: string,
  threadId?: string | null,
  request?: string,
  mode?: PanelMode
) => store.set(pendingRoomDestinationAtom, { roomId, id, threadId, request, mode });

// Only a visible job action in a retained thread needs to bring its room on screen.
export const JobPanelNavigationContext = createContext<
  ((roomId: string, threadId: string | null) => void) | undefined
>(undefined);

export function useOpenJobPanel() {
  const store = useStore();
  const navigateToJob = useContext(JobPanelNavigationContext);
  return (id: JobPanelId, roomId: string, threadId: string | null, run: string) => {
    openJobPanel(store, id, roomId, threadId, run);
    navigateToJob?.(roomId, threadId);
  };
}

export function bindRoomDestinationAlias(
  store: ReturnType<typeof createStore>,
  state: unknown,
  alias: string | undefined,
  roomId: string | undefined
) {
  const pending = store.get(pendingRoomDestinationAtom);
  if (!alias?.startsWith('#') || !roomId?.startsWith('!')) return;
  if (pending?.roomId !== alias || !('destination' in pending)) return;
  if (pending.visitId !== readDestinationVisit(state)?.visitId) return;
  // Agent authority names the room it was authenticated in, never an alias.
  if (pending.request.initiator === 'agent') return;
  store.set(pendingRoomDestinationAtom, {
    ...pending,
    roomId,
    destination: {
      ...pending.destination,
      params: { ...pending.destination.params, room: roomId },
    },
    request: { ...pending.request, params: { ...pending.request.params, room: roomId } },
  });
}

export {
  DestinationNavigatorContext,
  useDestinationNavigator,
  useOpenDestination,
  type DestinationNavigator,
  type RoomDestinationHost,
  type RoomDestinationSnapshot,
} from '../destinations/destinationNavigator';
