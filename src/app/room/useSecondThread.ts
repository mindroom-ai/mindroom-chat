import { useCallback, useLayoutEffect, useMemo } from 'react';
import { atom, useAtomValue, useStore, type PrimitiveAtom } from 'jotai';
import { ClientEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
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
import { isJoinedRoom } from '../navigation/routeVisibility';
import {
  sameThread,
  type SecondThreadControl,
  type ThreadDragData,
} from '../navigation/secondThread';
import { secondThreadStorageKey } from '../preferences/accountStorageKeys';

import { useThreadRootEvent } from '../threads/useThreadRootEvent';
import { saveThreadReadingPlace, useRetainKeptThread } from './threadHandoff';

type Picked = {
  thread: ThreadDragData;
  focus?: boolean;
  movingFrom?: string;
  previous?: ThreadDragData;
};
const validRootId = (id: unknown): id is string => isConfirmedMatrixEventId(id) && id.length > 1;
const secondThreadRootStatus = (room: Room, id: string) => {
  if (!validRootId(id)) return 'invalid';
  if (!isThreadRouteReady(room, id)) return 'loading';
  return resolveCanonicalThreadRootId(room, id) === id && !isPendingLocalEchoThreadRoot(room, id)
    ? 'ready'
    : 'invalid';
};
const sessionPicks = new WeakMap<MatrixClient, PrimitiveAtom<Picked | undefined>>();
const picksFor = (mx: MatrixClient, key: string) => {
  const existing = sessionPicks.get(mx);
  if (existing) return existing;
  // Old room and overview maps give us no single pick to restore.
  const saved = getLocalStorageItem<unknown>(key, undefined);
  const pick = atom<Picked | undefined>(
    isRecord(saved) && typeof saved.roomId === 'string' && validRootId(saved.rootId)
      ? { thread: { roomId: saved.roomId, rootId: saved.rootId } }
      : undefined
  );
  sessionPicks.set(mx, pick);
  return pick;
};

/** One live pick across conversation hosts, even if identity storage is unavailable. */
export const useSecondThread = ({
  mx,
  main,
  locationKey,
  enabled = true,
  retainDrafts = enabled,
}: {
  mx: MatrixClient;
  main?: ThreadDragData;
  locationKey: string;
  enabled?: boolean;
  retainDrafts?: boolean;
}) => {
  const key = secondThreadStorageKey(mx.getSafeUserId());
  const store = useStore();
  const pickAtom = picksFor(mx, key);
  const picked = useAtomValue(pickAtom);
  const selected = picked?.thread;
  const joined = useJoinedRoom(mx, enabled ? selected?.roomId : undefined);
  const persist = useCallback(
    (next?: ThreadDragData) =>
      setLocalStorageItem(key, next && { roomId: next.roomId, rootId: next.rootId }),
    [key]
  );
  const close = useCallback(() => {
    if (!selected || store.get(pickAtom)?.thread !== selected) return;
    store.set(pickAtom, undefined);
    persist(undefined);
  }, [persist, pickAtom, selected, store]);
  const isMain = sameThread(main, selected);
  const inTransit = picked?.movingFrom === locationKey;
  const rootId = selected?.rootId;
  const sourceRoomId = selected?.roomId;
  useLayoutEffect(() => {
    if (!sourceRoomId) return undefined;
    // A forgotten room can disappear from the SDK without a membership event.
    const forget = (roomId: string) => {
      if (roomId === sourceRoomId) close();
    };
    mx.on(ClientEvent.DeleteRoom, forget);
    return () => void mx.removeListener(ClientEvent.DeleteRoom, forget);
  }, [close, mx, sourceRoomId]);
  useThreadRootEvent(joined, rootId);
  const rootStatus = joined && rootId ? secondThreadRootStatus(joined, rootId) : 'loading';
  const verified = rootStatus === 'ready';
  const source = picked && enabled ? mx.getRoom(picked.thread.roomId) : undefined;
  const invalid =
    picked &&
    ((source && source.getMyMembership() && !isJoinedRoom(source)) ||
      (joined && (joined.isSpaceRoom() || rootStatus === 'invalid')));
  const thread = enabled && picked && joined && !invalid && !isMain ? picked.thread : undefined;
  // In transit the new pick is still the mounted main view. Lease the outgoing side until the
  // address changes, then lease the new side. The promoted view claims its draft in that commit.
  useRetainKeptThread(
    mx,
    retainDrafts && !invalid ? (inTransit && isMain ? picked?.previous : selected) : undefined
  );

  useLayoutEffect(() => {
    if (!enabled || !picked || store.get(pickAtom) !== picked) return;
    if (invalid) close();
    else if ((picked.focus && verified) || (picked.movingFrom !== undefined && !inTransit)) {
      store.set(pickAtom, { thread: picked.thread });
    }
  }, [close, enabled, inTransit, invalid, pickAtom, picked, store, verified]);

  useLayoutEffect(() => {
    if (enabled && !invalid && verified && store.get(pickAtom)?.thread === selected) {
      persist(selected);
    }
  }, [enabled, invalid, persist, pickAtom, selected, store, verified]);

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
  const move = (target: ThreadDragData) => {
    if (!canMove(target)) return false;
    persist(target);
    saveThreadReadingPlace(mx, store, target);
    if (selected) saveThreadReadingPlace(mx, store, selected);
    store.set(pickAtom, { thread: target, movingFrom: locationKey, previous: selected });
    return true;
  };
  return {
    controlEnabled: enabled,
    selected,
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
