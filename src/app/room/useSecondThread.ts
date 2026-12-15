import { useCallback, useLayoutEffect } from 'react';
import { atom, useAtomValue, useStore, type PrimitiveAtom } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { useLocation } from 'react-router-dom';
import {
  isConfirmedMatrixEventId,
  isPendingLocalEchoThreadRoot,
  isThreadRouteReady,
  resolveCanonicalThreadRootId,
} from '../event-store/threads/threadRouteUtils';
import { isRecord } from '../lib/isRecord';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { useJoinedRoom } from '../matrix/hooks/useJoinedRoom';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { isInSpace } from '../matrix/state/spaceAncestors';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { sameThread, type ThreadDragData } from '../navigation/secondThread';
import {
  getResolvingOverviewOrigin,
  isRoomInThreadOverview,
  resolveInheritableOverviewOrigin,
  threadOverviewIdentity,
  type ThreadOverviewIdentity,
} from '../navigation/threadNavigation';
import {
  overviewSecondThreadStorageKey,
  secondThreadStorageKey,
} from '../preferences/accountStorageKeys';

import { useThreadRootEvent } from '../threads/useThreadRootEvent';
import { saveThreadReadingPlace, useRetainKeptThread } from './threadHandoff';

export type SecondThreadScope = ThreadOverviewIdentity | { kind: 'room'; roomId: string };

type Picked = {
  thread: ThreadDragData;
  focus?: boolean;
  movingFrom?: string;
  previous?: ThreadDragData;
};
type Picks = ReadonlyMap<string, Picked | undefined>;
const sessionPicks = new WeakMap<MatrixClient, PrimitiveAtom<Picks>>();
const picksFor = (mx: MatrixClient) => {
  const existing = sessionPicks.get(mx);
  if (existing) return existing;
  const picks = atom<Picks>(new Map());
  sessionPicks.set(mx, picks);
  return picks;
};

const readAll = (key: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(getStorageItemSafe(getSafeLocalStorage(), key) ?? '{}');
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
};

const validRootId = (id: unknown): id is string => isConfirmedMatrixEventId(id) && id.length > 1;
const secondThreadRootStatus = (room: Room, id: string) => {
  if (!validRootId(id)) return 'invalid';
  if (!isThreadRouteReady(room, id)) return 'loading';
  return resolveCanonicalThreadRootId(room, id) === id && !isPendingLocalEchoThreadRoot(room, id)
    ? 'ready'
    : 'invalid';
};
const savedPick = (key: string, id: string, roomId: string | undefined): Picked | undefined => {
  const saved = readAll(key)[id];
  if (roomId && validRootId(saved)) return { thread: { roomId, rootId: saved } };
  if (!roomId && isRecord(saved) && typeof saved.roomId === 'string' && validRootId(saved.rootId)) {
    return { thread: { roomId: saved.roomId, rootId: saved.rootId } };
  }
  return undefined;
};

export const useSecondThreadOrigin = (mx: MatrixClient, roomId: string) => {
  const location = useLocation();
  const roomToParents = useAtomValue(roomToParentsAtom);
  const directRooms = useAtomValue(mDirectAtom);
  const sessionId = useActiveSession()?.sessionId;
  const origin = resolveInheritableOverviewOrigin(
    { mx, location, roomToParents, directRooms },
    roomId,
    sessionId
  );
  if (origin) return threadOverviewIdentity(mx, origin.exitPath);
  const pending = getResolvingOverviewOrigin(mx, location, sessionId);
  return pending?.roomId === roomId &&
    isRoomInThreadOverview(mx, roomToParents, directRooms, roomId, pending.exitPath)
    ? threadOverviewIdentity(mx, pending.exitPath)
    : undefined;
};

/** The live pick follows its scope across hosts, even if storage is unavailable. Only identities persist. */
export const useSecondThread = ({
  mx,
  scope,
  main,
  locationKey,
  enabled = true,
  retainDrafts = enabled,
}: {
  mx: MatrixClient;
  scope: SecondThreadScope;
  main?: ThreadDragData;
  locationKey: string;
  enabled?: boolean;
  retainDrafts?: boolean;
}) => {
  const { kind } = scope;
  const roomId = scope.kind === 'room' ? scope.roomId : undefined;
  const spaceId = scope.kind === 'space' ? scope.spaceId : undefined;
  const id = roomId ?? spaceId ?? 'global';
  const key = (roomId ? secondThreadStorageKey : overviewSecondThreadStorageKey)(
    mx.getSafeUserId()
  );
  const index = `${kind}:${id}`;
  const store = useStore();
  const picksAtom = picksFor(mx);
  const picks = useAtomValue(picksAtom);
  const picked = picks.has(index) ? picks.get(index) : savedPick(key, id, roomId);
  const joined = useJoinedRoom(mx, enabled ? picked?.thread.roomId : undefined);
  const parents = useAtomValue(roomToParentsAtom);
  const direct = useAtomValue(mDirectAtom);
  const eligible = useCallback(
    (room: Room) =>
      !room.isSpaceRoom() &&
      (roomId === undefined || room.roomId === roomId) &&
      (spaceId === undefined ||
        (!direct.has(room.roomId) && isInSpace(parents, room.roomId, spaceId))),
    [direct, parents, roomId, spaceId]
  );
  const update = useCallback(
    (next: Picked | undefined) => {
      store.set(picksAtom, (all) => new Map(all).set(index, next));
    },
    [index, picksAtom, store]
  );
  const persist = useCallback(
    (next: ThreadDragData | undefined) => {
      const all = readAll(key);
      if (next) all[id] = roomId ? next.rootId : next;
      else delete all[id];
      setStorageItemSafe(getSafeLocalStorage(), key, JSON.stringify(all));
    },
    [id, key, roomId]
  );
  const close = useCallback(() => {
    update(undefined);
    persist(undefined);
  }, [persist, update]);
  const isMain = sameThread(main, picked?.thread);
  const inTransit = picked?.movingFrom === locationKey;
  const rootId = picked?.thread.rootId;
  const sourceRoomId = picked?.thread.roomId;
  useThreadRootEvent(joined, rootId);
  const rootStatus = joined && rootId ? secondThreadRootStatus(joined, rootId) : 'loading';
  const verified = rootStatus === 'ready';
  const source = picked && enabled ? mx.getRoom(picked.thread.roomId) : undefined;
  const invalid =
    picked &&
    ((source && source.getMyMembership() && !isJoinedRoom(source)) ||
      (joined && (!eligible(joined) || rootStatus === 'invalid')));
  const thread = enabled && picked && joined && !invalid && !isMain ? picked.thread : undefined;
  useRetainKeptThread(mx, retainDrafts && !invalid ? picked?.thread : undefined);
  useRetainKeptThread(mx, retainDrafts && inTransit ? picked?.previous : undefined);

  useLayoutEffect(() => {
    if (!enabled || !picked) return;
    if (invalid || (isMain && !inTransit)) close();
    else if ((picked.focus && verified) || (picked.movingFrom !== undefined && !inTransit)) {
      update({ thread: picked.thread, movingFrom: inTransit ? locationKey : undefined });
    }
  }, [close, enabled, inTransit, invalid, isMain, locationKey, picked, update, verified]);

  useLayoutEffect(() => {
    if (enabled && !invalid && !isMain && verified && sourceRoomId && rootId) {
      persist({ roomId: sourceRoomId, rootId });
    }
  }, [enabled, invalid, isMain, persist, rootId, sourceRoomId, verified]);

  const allowedRoom = (target: ThreadDragData) => {
    const room = enabled ? mx.getRoom(target.roomId) : undefined;
    return room && isJoinedRoom(room) && eligible(room) ? room : undefined;
  };
  // A cold saved pick can be promoted by the narrow recovery control, like opening a link.
  const allows = (target: ThreadDragData) => {
    const room = allowedRoom(target);
    return !!room && secondThreadRootStatus(room, target.rootId) !== 'invalid';
  };
  const offers = (target: ThreadDragData) =>
    !sameThread(main, target) && !sameThread(picked?.thread, target) && allows(target);
  const canMove = (target: ThreadDragData) => {
    const room = allowedRoom(target);
    return (
      !!room && sameThread(main, target) && secondThreadRootStatus(room, target.rootId) === 'ready'
    );
  };
  const open = (target: ThreadDragData, { moving = false } = {}) => {
    if (!(moving ? canMove(target) : offers(target))) return;
    if (moving) {
      persist(target);
      saveThreadReadingPlace(mx, target);
      if (picked) saveThreadReadingPlace(mx, picked.thread);
    }
    update({
      thread: target,
      focus: !moving,
      movingFrom: moving ? locationKey : undefined,
      previous: moving ? picked?.thread : undefined,
    });
  };
  return {
    thread,
    room: thread ? joined : undefined,
    verified,
    focus: !!thread && !!picked?.focus,
    open,
    close,
    offers,
    allows,
    canMove,
  };
};
