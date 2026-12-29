import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import {
  NavigationType,
  UNSAFE_DataRouterContext,
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
} from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../matrix/state/roomList';
import { canRenderRoutedRoom } from './routeVisibility';

type PendingJoin = {
  client: MatrixClient;
  roomId: string;
  visit: Location;
  /** The replacement path while still at the source, absent once it arrives. */
  to?: string;
};

export const RoomJoinHandoffContext = createContext<{
  waitingRoomId?: string;
  replace: (roomId: string, pathname: string) => void;
  clear: () => void;
} | null>(null);

/** One HTTP-to-sync handoff across the signed-in visits that replace each other. */
export function RoomJoinHandoff({ children }: { children: ReactNode }) {
  const client = useMatrixClient();
  const rooms = useAtomValue(allRoomsAtom);
  const location = useLocation();
  const action = useNavigationType();
  const navigate = useNavigate();
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  const [pending, setPending] = useState<PendingJoin>();
  const here = pending?.client === client && pending.visit === location;
  let waitingRoomId: string | undefined;
  if (pending) {
    if (pending.client !== client || canRenderRoutedRoom(client.getRoom(pending.roomId), rooms)) {
      setPending(undefined);
    } else if (!here) {
      const { visit } = pending;
      const arrived =
        action === NavigationType.Replace &&
        pending.to === location.pathname &&
        visit.search === location.search &&
        visit.hash === location.hash &&
        visit.state === location.state;
      setPending(arrived ? { client, visit: location, roomId: pending.roomId } : undefined);
    } else if (!pending.to) {
      waitingRoomId = pending.roomId;
    }
  }

  const replace = useCallback(
    (roomId: string, pathname: string) => {
      if (here || pathname === location.pathname || isClientDeactivated(client)) return;
      if (
        router &&
        (router.state.location.key !== location.key || router.state.navigation.state !== 'idle')
      )
        return;
      setPending({ client, visit: location, to: pathname, roomId });
      void navigate(
        { pathname, search: location.search, hash: location.hash },
        { replace: true, state: location.state }
      );
    },
    [client, here, location, navigate, router]
  );
  const clear = useCallback(() => setPending(undefined), []);
  return (
    <RoomJoinHandoffContext value={{ waitingRoomId, replace, clear }}>
      {children}
    </RoomJoinHandoffContext>
  );
}
