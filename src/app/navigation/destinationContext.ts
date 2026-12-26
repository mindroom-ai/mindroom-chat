import { atom } from 'jotai';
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
  | { path: string; destination: ResolvedDestination; request: DestinationRequest }
  | { id: string; request?: unknown }
);
export const pendingRoomDestinationAtom = atom<PendingRoomDestination | undefined>(undefined);
export const destinationNoticeAtom = atom<DestinationError | undefined>(undefined);

export {
  DestinationNavigatorContext,
  useDestinationNavigator,
  useOpenDestination,
  type DestinationNavigator,
  type RoomDestinationHost,
} from '../destinations/destinationNavigator';
