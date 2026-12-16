import { useContext } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { UNSAFE_DataRouterContext, UNSAFE_LocationContext } from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getActiveSession } from '../matrix/session/sessions';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { isInSpace } from '../matrix/state/spaceAncestors';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { ACTIVITY_PATH, DIRECT_PATH, ROOM_LINK_PATH, THREADS_PATH } from '../routes/paths';
import {
  getActivityPath,
  getActivityRoomPath,
  getDirectPath,
  getDirectRoomPath,
  getHomePath,
  getHomeRoomPath,
  getSpacePath,
  getSpaceRoomPath,
  getThreadsPath,
  getThreadsRoomPath,
} from '../routes/pathUtils';
import { useOptionalNavToActivePathAtom } from '../routes/useNavToActivePath';
import { isJoinedRoom } from './routeVisibility';
import { resolveKnownRoomId } from './useResolvedRoomIdOrAlias';
import { routeSegment } from './useRoomRouteParams';

/** The list for a room's section, or the path to a room within that same section. */
export function sectionPathOf(spaceId?: string, section?: string, roomId?: string): string {
  if (spaceId) return roomId ? getSpaceRoomPath(spaceId, roomId) : getSpacePath(spaceId);
  if (section === DIRECT_PATH) return roomId ? getDirectRoomPath(roomId) : getDirectPath();
  if (section === ACTIVITY_PATH) return roomId ? getActivityRoomPath(roomId) : getActivityPath();
  if (section === THREADS_PATH) return roomId ? getThreadsRoomPath(roomId) : getThreadsPath();
  return roomId ? getHomeRoomPath(roomId) : getHomePath();
}

export const pendingRoomExitAtom = atom<{ client: MatrixClient; key: string; preview: boolean }>();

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
export function useRoomExit() {
  const client = useMatrixClient();
  const store = useStore();
  const rememberedPaths = useOptionalNavToActivePathAtom();
  const location = useContext(UNSAFE_LocationContext)?.location;
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  return (roomId: string, previewAddress?: string) => {
    if (!location || !router) return undefined;
    const isHere = () =>
      router.state.location.key === location.key && router.state.navigation.state === 'idle';
    if (!isHere()) return undefined;
    // The sidebar is rendered by an ancestor route, outside the active room outlet.
    const activeRoute = router.state.matches.at(-1);
    const params = activeRoute?.params ?? {};
    const first = routeSegment(location.pathname, 1);
    const second = routeSegment(location.pathname, 2);
    const spaceId = params.spaceIdOrAlias ? resolveKnownRoomId(client, first) : undefined;
    const roomSegment = params.roomIdOrAlias ? second : undefined;
    const active = previewAddress
      ? (params.spaceIdOrAlias && first === previewAddress) || roomSegment === previewAddress
      : resolveKnownRoomId(client, roomSegment) === roomId;
    if (!active) return undefined;

    const section = `/${first ?? ''}/`;
    const session = getActiveSession()?.sessionId;
    const before = store.get(roomToParentsAtom).get(roomId);
    const pending = { client, key: location.key, preview: previewAddress !== undefined };
    const clear = () => {
      if (store.get(pendingRoomExitAtom) === pending) store.set(pendingRoomExitAtom, undefined);
    };
    const unsubscribe = router.subscribe(() => {
      if (!isHere()) clear();
    });
    store.set(pendingRoomExitAtom, pending);
    return (success: boolean) => {
      unsubscribe();
      // Navigation or account teardown may already have cleared this exit.
      if (store.get(pendingRoomExitAtom) !== pending) return;
      if (!success || !isHere() || session !== getActiveSession()?.sessionId) {
        clear();
        return;
      }
      const space = spaceId && spaceId !== roomId ? client.getRoom(spaceId) : null;
      const selectedSpace = space?.isSpaceRoom() && isJoinedRoom(space) ? space.roomId : undefined;
      const parents = store.get(roomToParentsAtom);
      const directs = store.get(mDirectAtom);
      const matches = [...(before ?? [])].filter((id) => {
        const parent = client.getRoom(id);
        return (
          id !== roomId &&
          parents.get(roomId)?.has(id) &&
          parent &&
          !parent.isSpaceRoom() &&
          isJoinedRoom(parent) &&
          (!spaceId || (selectedSpace && isInSpace(parents, id, selectedSpace))) &&
          (section !== DIRECT_PATH || directs.has(id))
        );
      });
      const parent =
        matches.length === 1 && activeRoute?.route.path !== ROOM_LINK_PATH ? matches[0] : undefined;
      // A section list on a phone preserves its last room. Do not restore a room we just exited.
      if (rememberedPaths) {
        for (const [navId, { pathname }] of store.get(rememberedPaths)) {
          const address = routeSegment(pathname, 2);
          if (
            address &&
            (address === roomSegment || resolveKnownRoomId(client, address) === roomId)
          ) {
            store.set(rememberedPaths, { type: 'DELETE', navId });
          }
        }
      }
      void router
        .navigate(sectionPathOf(selectedSpace, section, parent), { replace: true })
        .finally(clear);
    };
  };
}
