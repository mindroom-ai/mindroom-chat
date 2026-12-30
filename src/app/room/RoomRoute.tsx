import {
  pendingRoomDestinationAtom,
  destinationNoticeAtom,
  useDestinationNavigator,
} from '../navigation/destinationContext';
import { type ReactNode, useLayoutEffect } from 'react';
import { Box, Spinner } from 'folds';
import {
  Navigate,
  NavigationType,
  useLocation,
  useNavigationType,
  useSearchParams,
} from 'react-router-dom';
import { useAtomValue, useStore } from 'jotai';
import { readDestinationVisit } from '../routes/historyStack';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useResolvedRoomIdOrAlias } from '../navigation/useResolvedRoomIdOrAlias';
import { useRoomExitTarget } from '../navigation/useRoomExit';
import { IsDirectRoomProvider, RoomProvider } from '../matrix/hooks/useRoom';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { allRoomsAtom } from '../matrix/state/roomList';
import { JoinBeforeNavigate } from '../rooms/join/JoinBeforeNavigate';
import { getRoomSearchParams } from '../routes/pathSearchParam';
import { getSpacePath } from '../routes/pathUtils';
import { CanonicalRoomLinkRedirect } from '../navigation/CanonicalRoomLinkRedirect';
import { ROUTE_PARAM_SEGMENT, useRoomRouteParams } from '../navigation/useRoomRouteParams';
import { useClientStartupContext } from '../matrix/ClientStartupContext';
import {
  canRenderRoutedRoom,
  isJoinedRoom,
  shouldDeferRoomRouteFallback,
} from '../navigation/routeVisibility';
import {
  canOpenSpaceRoomSettings,
  openRoomSettingsDestination,
} from '../navigation/roomSettingsState';
import { ContainerColor } from '../ui/styles/ContainerColor.css';

/** Shown while a room or space alias in the URL resolves to its room ID. */
export function RouteResolving() {
  return (
    <Box
      className={ContainerColor({ variant: 'Background' })}
      grow="Yes"
      alignItems="Center"
      justifyContent="Center"
    >
      <Spinner variant="Secondary" size="400" />
    </Box>
  );
}

/**
 * A room route: `children` (the room) inside the room's providers when joined, otherwise its
 * summary with a way to join. The joined rooms list re-renders the route when a join lands, so
 * the room opens without another click.
 */
export function RoomRoute({
  children,
  redirectToCanonical = false,
}: {
  children: ReactNode;
  redirectToCanonical?: boolean;
}) {
  const mx = useMatrixClient();
  const { roomIdOrAlias = '', eventId } = useRoomRouteParams();
  const [searchParams] = useSearchParams();
  const { viaServers, threadId } = getRoomSearchParams(searchParams);
  const { roomId, serverRoomId, isResolvingAlias } = useResolvedRoomIdOrAlias(roomIdOrAlias);
  const { hasCompletedInitialSync } = useClientStartupContext();
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const directs = useAtomValue(mDirectAtom);
  const room = mx.getRoom(roomId ?? '');
  const joined = room && canRenderRoutedRoom(room, joinedRoomIds) ? room : undefined;
  const space = joined?.isSpaceRoom() ?? false;
  const resolving = shouldDeferRoomRouteFallback({
    hasCompletedInitialSync,
    isResolvingAlias,
    room,
    routedRoomIds: joinedRoomIds,
  });
  const showsRoom = !!joined && !space;
  const destinations = useDestinationNavigator();
  const action = useNavigationType();
  useRoomExitTarget(showsRoom && !redirectToCanonical ? serverRoomId : undefined);
  const location = useLocation();
  const { key, state } = location;
  const store = useStore();
  useLayoutEffect(() => {
    // A join preview or space has no Room to take the request. Leave it alone during alias
    // resolution and initial sync, when the same visit may still show the destination room.
    if (resolving) return;
    const pending = store.get(pendingRoomDestinationAtom);
    if (
      !pending ||
      (pending.visitId !== undefined &&
        (action === NavigationType.Pop || pending.visitId !== readDestinationVisit(state)?.visitId))
    )
      return;
    if (!showsRoom) {
      store.set(pendingRoomDestinationAtom, undefined);
      if ('destination' in pending) {
        if (
          joined &&
          space &&
          isJoinedRoom(joined) &&
          pending.roomId === roomId &&
          pending.threadId === threadId &&
          canOpenSpaceRoomSettings(pending.destination, threadId)
        ) {
          const denial = destinations.evaluate(pending.request);
          if (denial) store.set(destinationNoticeAtom, denial);
          else openRoomSettingsDestination(store, joined.roomId, pending.destination);
        } else store.set(destinationNoticeAtom, 'roomUnavailable');
      } else if (pending.visitId) store.set(destinationNoticeAtom, 'roomUnavailable');
    } else if (
      pending.visitId !== undefined &&
      pending.roomId !== roomId &&
      pending.roomId !== roomIdOrAlias
    ) {
      store.set(pendingRoomDestinationAtom, undefined);
    }
  }, [
    action,
    destinations,
    joined,
    key,
    state,
    resolving,
    showsRoom,
    space,
    store,
    roomId,
    roomIdOrAlias,
    threadId,
  ]);

  if (resolving) return <RouteResolving />;
  const isDirect = !!joined && directs.has(joined.roomId);
  if (redirectToCanonical && joined) {
    return <CanonicalRoomLinkRedirect roomId={joined.roomId} eventId={eventId} isSpace={space} />;
  }
  if (!joined) {
    return (
      <JoinBeforeNavigate
        key={roomIdOrAlias}
        roomIdOrAlias={roomIdOrAlias}
        unresolvedAlias={
          roomId === undefined
            ? { location, segment: ROUTE_PARAM_SEGMENT.roomIdOrAlias }
            : undefined
        }
        eventId={eventId}
        viaServers={viaServers}
        threadId={threadId}
        redirectToCanonical={redirectToCanonical}
      />
    );
  }

  // A joined space opened by a room address (a link, Join with Address) shows as a space.
  if (space) return <Navigate to={getSpacePath(roomIdOrAlias)} state={state} replace />;
  return (
    <RoomProvider value={joined}>
      <IsDirectRoomProvider value={isDirect}>{children}</IsDirectRoomProvider>
    </RoomProvider>
  );
}
