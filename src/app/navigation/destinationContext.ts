import { atom, type createStore } from 'jotai';
import { isRecord } from '../lib/isRecord';
import type {
  DestinationError,
  DestinationRequest,
  ResolvedDestination,
} from '../destinations/destinationRegistry';

/** There is only one pending room handoff, including existing SDK panel payloads. */
export type PendingRoomDestination = {
  roomId: string;
  threadId?: string;
} & (
  | { visitId: string; destination: ResolvedDestination; request: DestinationRequest }
  | { id: string; request?: unknown }
);
export const pendingRoomDestinationAtom = atom<PendingRoomDestination | undefined>(undefined);
export const destinationNoticeAtom = atom<DestinationError | undefined>(undefined);

/** The presentation marker outlives this actionable, one-shot visit. */
export const roomDestinationVisit = (state: unknown): string | undefined =>
  isRecord(state) && typeof state.roomDestinationVisit === 'string'
    ? state.roomDestinationVisit
    : undefined;

export function bindRoomDestinationAlias(
  store: ReturnType<typeof createStore>,
  state: unknown,
  alias: string | undefined,
  roomId: string | undefined
) {
  const pending = store.get(pendingRoomDestinationAtom);
  if (!alias?.startsWith('#') || !roomId?.startsWith('!')) return;
  if (pending?.roomId !== alias || !('destination' in pending)) return;
  if (pending.visitId !== roomDestinationVisit(state)) return;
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
