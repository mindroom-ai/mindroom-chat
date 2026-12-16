import { useContext, useLayoutEffect } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { UNSAFE_DataRouterContext, UNSAFE_LocationContext, useLocation } from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isRoomAlias } from '../matrix/matrix';
import { isEmojiRoom } from '../matrix/room';
import { getActiveSession } from '../matrix/session/sessions';
import { navigationRoomsAtom } from '../matrix/state/archivedRooms';
import { allRoomsAtom } from '../matrix/state/roomList';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { reachesSpaceDirectly } from '../matrix/state/spaceAncestors';
import {
  ACTIVITY_PATH,
  DIRECT_PATH,
  HOME_PATH,
  ROOM_LINK_PATH,
  THREADS_PATH,
} from '../routes/paths';
import { getSpacePath, getSpaceRoomPath } from '../routes/pathUtils';
import { useOptionalNavToActivePathAtom } from '../routes/useNavToActivePath';
import { canRenderRoutedRoom, isJoinedRoom } from './routeVisibility';
import { resolveKnownRoomId } from './useResolvedRoomIdOrAlias';
import { ROUTE_PARAM_SEGMENT, routeSegment } from './useRoomRouteParams';

/** The list for a room's section, or the path to a room within that same section. */
export function sectionPathOf(
  spaceId: string | undefined,
  section: string,
  roomId?: string
): string {
  if (spaceId) return roomId ? getSpaceRoomPath(spaceId, roomId) : getSpacePath(spaceId);
  const root = [DIRECT_PATH, ACTIVITY_PATH, THREADS_PATH].includes(section) ? section : HOME_PATH;
  return roomId ? `${root}${encodeURIComponent(roomId)}` : root;
}

type ExitTarget = { client: MatrixClient; key: string; roomId: string };
export const roomRouteExitTargetAtom = atom<ExitTarget>();
export const spaceRouteExitTargetAtom = atom<ExitTarget>();
const routeTargets = { room: roomRouteExitTargetAtom, space: spaceRouteExitTargetAtom };
export const pendingRoomExitAtom = atom<ExitTarget & { preview: boolean }>();

/** Share a directory-resolved target with the sidebar for the lifetime of the displayed route. */
export function useRoomExitTarget(roomId?: string, kind: keyof typeof routeTargets = 'room') {
  const client = useMatrixClient();
  const { key } = useLocation();
  const store = useStore();
  const target = routeTargets[kind];
  useLayoutEffect(() => {
    if (!roomId) return undefined;
    const entry = { client, key, roomId };
    store.set(target, entry);
    return () => store.set(target, (current) => (current === entry ? undefined : current));
  }, [client, key, roomId, store, target]);
}

export function usePendingRoomExit() {
  const client = useMatrixClient();
  const location = useContext(UNSAFE_LocationContext)?.location;
  const pending = useAtomValue(pendingRoomExitAtom);
  return pending?.client === client && pending.key === location?.key ? pending : undefined;
}

/**
 * Starts at confirmation, not when the menu opens. The HTTP result owns the exit even if sync
 * unmounts its caller; the router owns the visit, even if React hasn't shown a new page yet.
 */
export function useRoomExit(preview = false) {
  const client = useMatrixClient();
  const store = useStore();
  const rememberedPaths = useOptionalNavToActivePathAtom();
  const location = useContext(UNSAFE_LocationContext)?.location;
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  return (roomId: string, previewAddress?: string) => {
    const session = getActiveSession()?.sessionId;
    const room = client.getRoom(roomId);
    // Read aliases at confirmation, before sync or Forget can drop the SDK room.
    const addresses = new Set([
      roomId,
      previewAddress,
      ...[room?.getCanonicalAlias?.(), ...(room?.getAltAliases?.() ?? [])].filter(isRoomAlias),
    ]);
    const complete = (success: boolean) => {
      if (!success || isClientDeactivated(client) || session !== getActiveSession()?.sessionId) {
        return false;
      }
      // The phone list remembers its last room even if the exit came from an inactive row.
      if (rememberedPaths) {
        for (const [navId, { pathname }] of store.get(rememberedPaths)) {
          const address = routeSegment(pathname, ROUTE_PARAM_SEGMENT.roomIdOrAlias);
          if (address && addresses.has(address)) {
            store.set(rememberedPaths, { type: 'DELETE', navId });
          }
        }
      }
      return true;
    };
    if (!location || !router) return complete;
    const isHere = () =>
      router.state.location.key === location.key && router.state.navigation.state === 'idle';
    if (!isHere()) return complete;
    // The sidebar is rendered by an ancestor route, outside the active room outlet.
    const activeRoute = router.state.matches.at(-1);
    const params = activeRoute?.params ?? {};
    const first = routeSegment(location.pathname, ROUTE_PARAM_SEGMENT.spaceIdOrAlias);
    const resolved = (kind: keyof typeof routeTargets, address?: string) => {
      const target = store.get(routeTargets[kind]);
      return target?.client === client && target.key === location.key
        ? target.roomId
        : resolveKnownRoomId(client, address);
    };
    const spaceId = params.spaceIdOrAlias ? resolved('space', first) : undefined;
    // A space preview replaces its outlet, even when the URL also names a child room.
    const spacePreview =
      preview &&
      params.spaceIdOrAlias &&
      (first === previewAddress ||
        !canRenderRoutedRoom(client.getRoom(spaceId ?? ''), store.get(allRoomsAtom)));
    const targetAddress = spacePreview
      ? first
      : params.roomIdOrAlias
        ? routeSegment(location.pathname, ROUTE_PARAM_SEGMENT.roomIdOrAlias)
        : undefined;
    const active = previewAddress
      ? targetAddress === previewAddress
      : (spacePreview ? spaceId : resolved('room', targetAddress)) === roomId;
    if (!targetAddress || !active) return complete;
    addresses.add(targetAddress);

    const section = `/${first?.toLowerCase() ?? ''}/`;
    const before = store.get(roomToParentsAtom).get(roomId);
    const pending = { client, key: location.key, roomId, preview };
    const clear = () => {
      if (store.get(pendingRoomExitAtom) === pending) store.set(pendingRoomExitAtom, undefined);
    };
    const unsubscribe = router.subscribe(() => {
      if (!isHere()) clear();
    });
    store.set(pendingRoomExitAtom, pending);
    return (success: boolean) => {
      unsubscribe();
      const exited = complete(success);
      // Navigation or account teardown may already have cleared this exit.
      if (store.get(pendingRoomExitAtom) !== pending) return;
      if (!exited || !isHere()) {
        clear();
        return;
      }
      const space = spaceId && spaceId !== roomId ? client.getRoom(spaceId) : null;
      const selectedSpace = space?.isSpaceRoom() && isJoinedRoom(space) ? space.roomId : undefined;
      const parents = store.get(roomToParentsAtom);
      const directs = store.get(mDirectAtom);
      const visible = store.get(navigationRoomsAtom);
      const joined = store.get(allRoomsAtom);
      const inSection = (id: string) => {
        if (!params.spaceIdOrAlias) {
          if (section === ACTIVITY_PATH || section === THREADS_PATH) return false;
          return section === DIRECT_PATH
            ? directs.has(id)
            : section !== HOME_PATH || !directs.has(id);
        }
        if (!selectedSpace || directs.has(id)) return false;
        // The Space list doesn't follow cached ancestry through a left subspace.
        return reachesSpaceDirectly(
          id,
          parents,
          (ancestor) => ancestor === selectedSpace,
          (ancestor) => joined.includes(ancestor)
        );
      };
      const candidates = [...(before ?? [])].filter((id) => {
        if (id === roomId || !parents.get(roomId)?.has(id) || !visible.includes(id)) return false;
        const parent = client.getRoom(id);
        return (
          parent &&
          !parent.isSpaceRoom() &&
          !isEmojiRoom(parent) &&
          isJoinedRoom(parent) &&
          inSection(id)
        );
      });
      const parent =
        candidates.length === 1 && activeRoute?.route.path !== ROOM_LINK_PATH
          ? candidates[0]
          : undefined;
      void router
        .navigate(sectionPathOf(selectedSpace, section, parent), { replace: true })
        .finally(clear);
    };
  };
}

/** Preview Forget and notice Retry share the request's navigation and restore cleanup. */
export function useForgetRoom() {
  const client = useMatrixClient();
  const startExit = useRoomExit(true);
  return async (roomId: string, address?: string) => {
    if (isClientDeactivated(client)) return;
    const finish = startExit(roomId, address);
    let success = false;
    try {
      await client.forget(roomId);
      success = true;
    } finally {
      finish(success);
    }
  };
}
