import { useCallback, useLayoutEffect, useMemo } from 'react';
import { atom, useAtomValue, useStore, type PrimitiveAtom } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { useLocation, useNavigationType } from 'react-router-dom';
import {
  isConfirmedMatrixEventId,
  isPendingLocalEchoThreadRoot,
  isThreadRouteReady,
  resolveCanonicalThreadRootId,
} from '../event-store/threads/threadRouteUtils';
import { isRecord } from '../lib/isRecord';
import { hasOpenOverlay } from '../lib/openOverlay';
import { useShortcut } from '../shortcuts/useShortcut';
import { getLocalStorageItem, setLocalStorageItem } from '../lib/state/atomWithLocalStorage';
import { useJoinedRoom } from '../matrix/hooks/useJoinedRoom';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { isJoinedRoom } from '../navigation/routeVisibility';
import {
  sameThread,
  type SecondThreadControl,
  type ThreadDragData,
} from '../navigation/secondThread';
import {
  isRoomInOverviewIdentity,
  resolveOverviewOrigin,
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
  const value = getLocalStorageItem<unknown>(key, undefined);
  return isRecord(value) ? value : {};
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

export const useSecondThreadOrigin = (
  mx: MatrixClient,
  roomId: string,
  currentThreadId?: string
) => {
  const location = useLocation();
  const roomToParents = useAtomValue(roomToParentsAtom);
  const directRooms = useAtomValue(mDirectAtom);
  const sessionId = useActiveSession()?.sessionId;
  const action = useNavigationType();
  return resolveOverviewOrigin(
    { mx, location, roomToParents, directRooms, currentThreadId },
    roomId,
    sessionId,
    { action, replace: true }
  )?.overview;
};

/** The live pick follows its scope across hosts, even if storage is unavailable. Only identities persist. */
export const useSecondThread = ({
  mx,
  scope,
  main,
  preserveMainPick = false,
  locationKey,
  enabled = true,
  retainDrafts = enabled,
}: {
  mx: MatrixClient;
  scope: SecondThreadScope;
  main?: ThreadDragData;
  /** A destination visit can show the pick as main without consuming it. */
  preserveMainPick?: boolean;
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
  const stored = useMemo(() => savedPick(key, id, roomId), [key, id, roomId]);
  const picked = picks.has(index) ? picks.get(index) : stored;
  const selected = picked?.thread;
  const joined = useJoinedRoom(mx, enabled ? picked?.thread.roomId : undefined);
  const parents = useAtomValue(roomToParentsAtom);
  const direct = useAtomValue(mDirectAtom);
  const eligible = useCallback(
    (room: Room) =>
      kind === 'room'
        ? !room.isSpaceRoom() && room.roomId === roomId
        : isRoomInOverviewIdentity(
            room,
            spaceId === undefined ? { kind: 'all' } : { kind: 'space', spaceId },
            parents,
            direct
          ),
    [direct, kind, parents, roomId, spaceId]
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
      setLocalStorageItem(key, all);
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
  // In transit the new pick is still the mounted main view. Lease the outgoing side until the
  // address changes, then lease the new side. The promoted view claims its draft in that commit.
  useRetainKeptThread(
    mx,
    retainDrafts && !invalid ? (inTransit && isMain ? picked?.previous : selected) : undefined
  );

  useLayoutEffect(() => {
    if (!enabled || !picked) return;
    if (invalid || (isMain && !inTransit && !preserveMainPick)) close();
    else if ((picked.focus && verified) || (picked.movingFrom !== undefined && !inTransit)) {
      update({ thread: picked.thread });
    }
  }, [close, enabled, inTransit, invalid, isMain, picked, preserveMainPick, update, verified]);

  useLayoutEffect(() => {
    if (enabled && !invalid && !isMain && verified && sourceRoomId && rootId) {
      persist({ roomId: sourceRoomId, rootId });
    }
  }, [enabled, invalid, isMain, persist, rootId, sourceRoomId, verified]);

  const allowedRoom = useCallback(
    (target: ThreadDragData) => {
      const room = enabled ? mx.getRoom(target.roomId) : undefined;
      return room && isJoinedRoom(room) && eligible(room) ? room : undefined;
    },
    [eligible, enabled, mx]
  );
  // A cold saved pick can be promoted by the narrow recovery control, like opening a link.
  const allows = useCallback(
    (target: ThreadDragData) => {
      const room = allowedRoom(target);
      return !!room && secondThreadRootStatus(room, target.rootId) !== 'invalid';
    },
    [allowedRoom]
  );
  const mainRoomId = main?.roomId;
  const mainRootId = main?.rootId;
  const offers = useCallback(
    (target: ThreadDragData) =>
      (target.roomId !== mainRoomId || target.rootId !== mainRootId) &&
      (target.roomId !== sourceRoomId || target.rootId !== rootId) &&
      allows(target),
    [allows, mainRoomId, mainRootId, rootId, sourceRoomId]
  );
  const canMove = (target: ThreadDragData) => {
    const room = allowedRoom(target);
    return (
      !!room && sameThread(main, target) && secondThreadRootStatus(room, target.rootId) === 'ready'
    );
  };
  const open = useCallback(
    (target: ThreadDragData) => {
      if (offers(target)) update({ thread: target, focus: true });
    },
    [offers, update]
  );
  const move = (target: ThreadDragData) => {
    if (!canMove(target)) return false;
    persist(target);
    saveThreadReadingPlace(mx, store, target);
    if (selected) saveThreadReadingPlace(mx, store, selected);
    update({ thread: target, movingFrom: locationKey, previous: selected });
    return true;
  };
  return {
    controlEnabled: enabled,
    thread,
    room: thread ? joined : undefined,
    verified,
    focus: !!thread && !!picked?.focus,
    open,
    move,
    close,
    offers,
    allows,
    canMove,
  };
};

/** The card capability is shared by both hosts. A room's cards (including plugins) stay local. */
export const useSecondThreadControl = (
  { controlEnabled, offers, open }: ReturnType<typeof useSecondThread>,
  roomId?: string,
  request?: (id: string, show: () => void) => void
): SecondThreadControl | undefined =>
  useMemo(() => {
    if (!controlEnabled) return undefined;
    const canOpen = (target: string, rootId: string) =>
      (roomId === undefined || target === roomId) && offers({ roomId: target, rootId });
    return {
      offers: canOpen,
      open: (target, rootId) => {
        if (!canOpen(target, rootId)) return;
        const show = () => open({ roomId: target, rootId });
        if (request) request('thread', show);
        else show();
      },
    };
  }, [controlEnabled, offers, open, request, roomId]);

/** Hosts choose their active list; the keyboard action uses the same card identity as its menu. */
export const useOpenThreadBesideShortcut = (
  control: SecondThreadControl | undefined,
  focusedCard: () => HTMLElement | null | undefined
) =>
  useShortcut('openThreadBeside', () => {
    if (!control || hasOpenOverlay()) return false;
    const card = focusedCard();
    if (!card || card.closest('[inert]')) return false;
    const rootId = card.dataset.threadRootId;
    const roomId = card.closest<HTMLElement>('[data-scroll-anchor][data-room-id]')?.dataset.roomId;
    if (!rootId || !roomId || !control.offers(roomId, rootId)) return false;
    control.open(roomId, rootId);
    return true;
  });
