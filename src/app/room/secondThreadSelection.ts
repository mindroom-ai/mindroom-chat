import { atom, type PrimitiveAtom, type useStore } from 'jotai';
import { ClientEvent, RoomEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { isRecord } from '../lib/isRecord';
import { getLocalStorageItem, setLocalStorageItem } from '../lib/state/atomWithLocalStorage';
import { onClientDeactivate } from '../matrix/client/closeClient';
import { isJoinedRoom } from '../navigation/routeVisibility';
import type { ThreadDragData } from '../navigation/secondThread';
import type { ViewedPlace } from '../navigation/viewedPlace';
import { secondThreadStorageKey } from '../preferences/accountStorageKeys';

type Store = ReturnType<typeof useStore>;

type Picked = {
  thread: ThreadDragData;
  focus?: boolean;
  move?: { fromKey: string; to?: ViewedPlace };
  previous?: ThreadDragData;
};
export const validSecondThreadRootId = (id: unknown): id is string =>
  isConfirmedMatrixEventId(id) && id.length > 1;

const sessionPicks = new WeakMap<MatrixClient, PrimitiveAtom<Picked | undefined>>();
export const secondThreadPick = (mx: MatrixClient, key: string) => {
  const existing = sessionPicks.get(mx);
  if (existing) return existing;
  // Old room and overview maps give us no single pick to restore.
  const saved = getLocalStorageItem<unknown>(key, undefined);
  const pick = atom<Picked | undefined>(
    isRecord(saved) && typeof saved.roomId === 'string' && validSecondThreadRootId(saved.rootId)
      ? { thread: { roomId: saved.roomId, rootId: saved.rootId } }
      : undefined
  );
  sessionPicks.set(mx, pick);
  return pick;
};

export const clearSecondThread = (
  store: Store,
  pick: PrimitiveAtom<Picked | undefined>,
  key: string
) => {
  setLocalStorageItem(key, undefined);
  store.set(pick, undefined);
};

/** Before sync: a confirmed loss can arrive before any pages, or without a membership event. */
export const observeSecondThreadRoom = (mx: MatrixClient, store: Store, userId: string) => {
  const key = secondThreadStorageKey(userId);
  const pick = secondThreadPick(mx, key);
  const forget = (roomId: string) => {
    if (store.get(pick)?.thread.roomId !== roomId) return;
    clearSecondThread(store, pick, key);
  };
  const membership = (room: Room) => {
    if (!isJoinedRoom(room)) forget(room.roomId);
  };
  mx.on(ClientEvent.DeleteRoom, forget);
  mx.on(RoomEvent.MyMembership, membership);
  const stop = () => {
    mx.removeListener(ClientEvent.DeleteRoom, forget);
    mx.removeListener(RoomEvent.MyMembership, membership);
  };
  const unbind = onClientDeactivate(mx, stop);
  return () => {
    unbind();
    stop();
  };
};
