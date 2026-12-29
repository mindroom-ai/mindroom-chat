import { useCallback, useLayoutEffect, useMemo } from 'react';
import { useAtomValue, useStore } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { useLocation, useNavigationType } from 'react-router-dom';
import {
  isPendingLocalEchoThreadRoot,
  isThreadRouteReady,
  resolveCanonicalThreadRootId,
} from '../event-store/threads/threadRouteUtils';
import { hasOpenOverlay } from '../lib/openOverlay';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { useShortcut } from '../shortcuts/useShortcut';
import { setLocalStorageItem } from '../lib/state/atomWithLocalStorage';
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
import { resolveOverviewOrigin } from '../navigation/threadNavigation';
import type { ViewedPlace } from '../navigation/viewedPlace';
import { secondThreadStorageKey } from '../preferences/accountStorageKeys';

import { useThreadRootEvent } from '../threads/useThreadRootEvent';
import {
  savedSecondThread,
  secondThreadPick,
  validSecondThreadRootId,
} from './secondThreadSelection';
import { saveThreadReadingPlace, useRetainKeptThread } from './threadHandoff';

const secondThreadRootStatus = (room: Room, id: string) => {
  if (!validSecondThreadRootId(id)) return 'invalid';
  if (!isThreadRouteReady(room, id)) return 'loading';
  return resolveCanonicalThreadRootId(room, id) === id && !isPendingLocalEchoThreadRoot(room, id)
    ? 'ready'
    : 'invalid';
};

/** The existing navigation scope, not a condition for showing or keeping the pin. */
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

/** The signed-in account holds the reading place even while no host is rendered. */
export const useRetainSecondThread = (mx: MatrixClient) => {
  const pick = useAtomValue(secondThreadPick(mx));
  useRetainKeptThread(mx, pick?.thread);
  // Keep the promoted thread's handle until the new address mounts its main view.
  useRetainKeptThread(mx, pick?.previous);
};

/**
 * One live pick across conversation hosts, even if identity storage is unavailable. Only what the
 * user does here changes the saved pick, so a tab cannot bring back one that another tab closed.
 */
export const useSecondThread = ({
  mx,
  main,
  locationKey,
  onMoveArrival,
  enabled = true,
}: {
  mx: MatrixClient;
  main?: ThreadDragData;
  locationKey: string;
  onMoveArrival?: (to: ViewedPlace) => void;
  enabled?: boolean;
}) => {
  const key = secondThreadStorageKey(mx.getSafeUserId());
  const store = useStore();
  const pickAtom = secondThreadPick(mx);
  const live = useAtomValue(pickAtom);
  const unread = enabled && live === undefined;
  // Read when a conversation first shows, not at startup: another tab may have closed it since.
  const saved = useMemo(() => (unread ? savedSecondThread(key) : undefined), [key, unread]);
  const picked = live ?? saved;
  const arrival = useLatestRef(onMoveArrival);
  const selected = picked?.thread;
  const joined = useJoinedRoom(mx, enabled ? selected?.roomId : undefined);
  const persist = useCallback(
    (next?: ThreadDragData) =>
      setLocalStorageItem(key, next && { roomId: next.roomId, rootId: next.rootId }),
    [key]
  );
  const close = useCallback(() => {
    if (!selected || store.get(pickAtom)?.thread !== selected) return;
    // Another tab's newer saved pick is not this tab's to remove.
    if (sameThread(savedSecondThread(key)?.thread, selected)) persist(undefined);
    store.set(pickAtom, null);
  }, [key, persist, pickAtom, selected, store]);
  const isMain = sameThread(main, selected);
  const rootId = selected?.rootId;
  const sourceRoomId = selected?.roomId;
  useThreadRootEvent(joined, rootId);
  const rootStatus = joined && rootId ? secondThreadRootStatus(joined, rootId) : 'loading';
  const verified = rootStatus === 'ready';
  const invalid = joined && (joined.isSpaceRoom() || rootStatus === 'invalid');
  const thread = enabled && picked && joined && !invalid && !isMain ? picked.thread : undefined;
  useLayoutEffect(() => {
    if (!enabled) return;
    if (store.get(pickAtom) === undefined) store.set(pickAtom, picked ?? null);
    if (!picked || store.get(pickAtom) !== picked) return;
    if (invalid) close();
    else if (picked.move && picked.move.fromKey !== locationKey) {
      // Only the first active host after the move can make room for the pin.
      store.set(pickAtom, { thread: picked.thread });
      if (thread && picked.move.to) arrival.current?.(picked.move.to);
    } else if (picked.focus && verified) {
      // A pick made here waits for its root before it is saved.
      persist(picked.thread);
      store.set(pickAtom, { thread: picked.thread });
    }
  }, [
    arrival,
    close,
    enabled,
    invalid,
    locationKey,
    persist,
    pickAtom,
    picked,
    store,
    thread,
    verified,
  ]);

  const allowedRoom = useCallback(
    (target: ThreadDragData) => {
      const room = enabled ? mx.getRoom(target.roomId) : undefined;
      return room && isJoinedRoom(room) && !room.isSpaceRoom() ? room : undefined;
    },
    [enabled, mx]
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
      if (!offers(target)) return;
      // Replacing with a cold root must not restore the old pick if the app reloads before verification.
      persist(undefined);
      store.set(pickAtom, { thread: target, focus: true });
    },
    [offers, persist, pickAtom, store]
  );
  const move = (target: ThreadDragData, to?: ViewedPlace) => {
    if (!canMove(target)) return false;
    persist(target);
    saveThreadReadingPlace(mx, store, target);
    if (thread) saveThreadReadingPlace(mx, store, thread);
    store.set(pickAtom, { thread: target, move: { fromKey: locationKey, to }, previous: thread });
    return true;
  };
  return {
    controlEnabled: enabled,
    occupied: !!joined && !invalid,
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
