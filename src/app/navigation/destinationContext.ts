import { atom, type createStore } from 'jotai';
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

export const openJobPanel = (
  store: ReturnType<typeof createStore>,
  id: 'subagents' | 'workflow',
  roomId: string,
  threadId?: string | null,
  request?: string,
  mode?: PanelMode
) => store.set(pendingRoomDestinationAtom, { roomId, id, threadId, request, mode });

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
