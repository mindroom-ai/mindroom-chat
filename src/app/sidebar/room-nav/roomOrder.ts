import { useMemo, useSyncExternalStore } from 'react';
import { ClientEvent, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { matchesEnum } from '../../lib/matchesEnum';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';

/**
 * Sidebar sort modes and hand-ordered room lists, plus a global activity time preference, in
 * `io.mindroom.room_order`: `{ lists, modes, showTimes?: boolean }`. Room list keys are `home`
 * or a space's room ID. Legacy room lists without `modes` resolve to `'manual'`.
 * The focused Space sidebar also saves `subspaces:<displayed parent ID>` lists without modes.
 */

/** The list of the Home page's Rooms section; a space's list is the space's room ID. */
export const HOME_ROOM_LIST = 'home';

export const subspaceOrderKey = (parentId: string): string => `subspaces:${parentId}`;

export type RoomSortMode = 'recent' | 'name' | 'manual';
/** Stored mode value; `'inherit'` lets a sub-space with a saved list inherit from its parent. */
export type StoredRoomSortMode = RoomSortMode | 'inherit';
export type RoomOrderLists = Record<string, string[]>;
export type RoomOrderData = {
  lists: RoomOrderLists;
  modes: Record<string, StoredRoomSortMode>;
  showTimes: boolean;
};
export type RoomOrderChanges = {
  lists?: Readonly<Record<string, readonly string[] | undefined>>;
  modes?: Readonly<Record<string, StoredRoomSortMode | undefined>>;
  showTimes?: boolean;
};

const VALID_MODES = new Set<string>(['recent', 'name', 'manual', 'inherit']);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isStoredMode = (value: unknown): value is StoredRoomSortMode =>
  typeof value === 'string' && VALID_MODES.has(value);
const isConcreteMode = (value: StoredRoomSortMode | undefined): value is RoomSortMode =>
  value === 'recent' || value === 'name' || value === 'manual';
const uniqueStrings = (value: unknown): string[] =>
  Array.isArray(value)
    ? [...new Set(value.filter((entry): entry is string => typeof entry === 'string'))]
    : [];

/** The saved lists in account data content, with malformed or empty ones dropped. */
export const parseRoomOrderLists = (content: unknown): RoomOrderLists => {
  const lists = isRecord(content) ? content.lists : undefined;
  if (!isRecord(lists)) return {};
  const parsed: RoomOrderLists = {};
  Object.entries(lists).forEach(([listId, order]) => {
    const roomIds = uniqueStrings(order);
    if (roomIds.length > 0) parsed[listId] = roomIds;
  });
  return parsed;
};

/** Parses `lists`, `modes`, and `showTimes` from `io.mindroom.room_order`, dropping invalid entries. */
export const parseRoomOrderData = (content: unknown): RoomOrderData => {
  const lists = parseRoomOrderLists(content);
  const modes: Record<string, StoredRoomSortMode> = {};
  if (isRecord(content) && isRecord(content.modes)) {
    Object.entries(content.modes).forEach(([id, mode]) => {
      if (isStoredMode(mode)) modes[id] = mode;
    });
  }
  const storedShowTimes = isRecord(content) ? content.showTimes : undefined;
  const showTimes =
    typeof storedShowTimes === 'boolean'
      ? storedShowTimes
      : isRecord(storedShowTimes) && Object.values(storedShowTimes).some((show) => show === true);
  return { lists, modes, showTimes };
};

/** Saved rooms still in `roomIds` first, then the rest in A to Z order. */
export const applyRoomOrder = (roomIds: readonly string[], saved?: readonly string[]): string[] => {
  if (!saved || saved.length === 0) return [...roomIds];
  const present = new Set(roomIds);
  const ordered = saved.filter((roomId) => present.has(roomId));
  const placed = new Set(ordered);
  return [...ordered, ...roomIds.filter((roomId) => !placed.has(roomId))];
};

/** `order` with `roomId` moved to `toIndex`; unchanged when absent. */
export const moveRoom = (order: readonly string[], roomId: string, toIndex: number): string[] => {
  const from = order.indexOf(roomId);
  if (from < 0) return [...order];
  const next = order.filter((id) => id !== roomId);
  next.splice(Math.max(0, Math.min(toIndex, next.length)), 0, roomId);
  return next;
};

/** Appends `roomId` to a saved manual order, keeping archived saved IDs and unsaved visible rooms. */
export const appendRoomOrder = (
  saved: readonly string[],
  visibleRoomIds: readonly string[],
  roomId: string
): string[] => [
  ...[...new Set([...saved, ...visibleRoomIds])].filter((id) => id !== roomId),
  roomId,
];

const patchSection = <T>(
  base: unknown,
  changes: Readonly<Record<string, T | undefined>>,
  clone: (value: T) => unknown
): Record<string, unknown> => {
  const next = { ...(isRecord(base) ? base : {}) };
  Object.entries(changes).forEach(([id, value]) => {
    if (value !== undefined) next[id] = clone(value);
    else delete next[id];
  });
  return next;
};

/** Applies `changes` (`lists`, `modes`, `showTimes`) while preserving unknown top-level keys. */
export const withRoomOrderChanges = (
  content: unknown,
  changes: RoomOrderChanges
): Record<string, unknown> => {
  const current = isRecord(content) ? content : {};
  const next: Record<string, unknown> = { ...current };
  if (changes.lists) next.lists = patchSection(current.lists, changes.lists, (order) => [...order]);
  if (changes.modes) {
    const modes = patchSection(current.modes, changes.modes, (mode) => mode);
    if (Object.keys(modes).length > 0) next.modes = modes;
    else delete next.modes;
  }
  if (changes.showTimes === true) next.showTimes = true;
  else if (changes.showTimes === false) delete next.showTimes;
  return next;
};

type SpaceOrderSection = {
  spaceId: string;
  inheritFrom: readonly string[] | undefined;
  orderedTop: readonly string[];
};

export type RoomOrders = {
  orderOf: (listId: string, roomIds: readonly string[]) => string[];
  modeOf: (listId: string, inheritFrom?: readonly string[]) => RoomSortMode;
  hasExplicitMode: (listId: string) => boolean;
  showTimes: boolean;
  hasSavedOrder: (listId: string) => boolean;
  save: (listId: string, order: string[]) => void;
  saveSubspaces: (listId: string, visibleOrder: string[]) => void;
  setMode: (
    listId: string,
    mode: RoomSortMode,
    currentOrder?: readonly string[],
    sections?: readonly SpaceOrderSection[]
  ) => void;
  setShowTimes: (show: boolean) => void;
  resetSubspaceOverride: (subspaceId: string) => void;
  appendRoom: (
    listId: string,
    visibleRoomIds: readonly string[],
    roomId: string,
    inheritFrom?: readonly string[]
  ) => void;
};

export type RoomOrder = {
  mode: RoomSortMode;
  showTimes: boolean;
  hasSavedOrder: boolean;
  save: (order: string[]) => void;
  setMode: (mode: RoomSortMode) => void;
  setShowTimes: (show: boolean) => void;
};

const createRoomOrderStore = (client: MatrixClient) => {
  const type = AccountDataEvent.MindroomRoomOrder;
  const getEvent = () => client.getAccountData(type as never);
  let pending: readonly RoomOrderChanges[] = [];
  let snapshot:
    { event: MatrixEvent | undefined; pending: typeof pending; data: RoomOrderData } | undefined;

  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const onAccountData = (event: MatrixEvent) => {
    if (matchesEnum(event.getType(), type)) notify();
  };

  const flush = async () => {
    const changes = pending[0];
    if (!changes) return;
    try {
      // The started SDK client waits for the sync echo. Base each full-event write on that
      // latest content, not the optimistic view (which may include other queued edits).
      const content = withRoomOrderChanges(getEvent()?.getContent(), changes);
      await client.setAccountData(type as never, content as never);
    } catch {
      // Drop a rejected edit but keep any later edits queued.
    }
    pending = pending.slice(1);
    void flush();
    notify();
  };

  return {
    subscribe: (listener: () => void) => {
      if (!listeners.size) client.on(ClientEvent.AccountData, onAccountData);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) client.off(ClientEvent.AccountData, onAccountData);
      };
    },
    getSnapshot: () => {
      const event = getEvent();
      if (snapshot && snapshot.event === event && snapshot.pending === pending) {
        return snapshot.data;
      }
      const content = pending.reduce<unknown>(withRoomOrderChanges, event?.getContent());
      snapshot = { event, pending, data: parseRoomOrderData(content) };
      return snapshot.data;
    },
    write: (changes: RoomOrderChanges) => {
      pending = [...pending, changes];
      if (pending.length === 1) void flush();
      notify();
    },
  };
};

// Home and focused Space can unmount independently while an edit is still waiting for sync.
const roomOrderStores = new WeakMap<MatrixClient, ReturnType<typeof createRoomOrderStore>>();
const getRoomOrderStore = (client: MatrixClient) => {
  let store = roomOrderStores.get(client);
  if (!store) {
    store = createRoomOrderStore(client);
    roomOrderStores.set(client, store);
  }
  return store;
};

/** Sidebar sorting and global activity times, including optimistic edits shared by every view. */
export const useRoomOrders = (): RoomOrders => {
  const { subscribe, getSnapshot, write } = getRoomOrderStore(useMatrixClient());
  const { lists, modes, showTimes } = useSyncExternalStore(subscribe, getSnapshot);

  return useMemo(() => {
    const hasSavedOrder = (id: string): boolean => (lists[id]?.length ?? 0) > 0;

    const explicitModeOf = (id: string): RoomSortMode | undefined => {
      const stored = modes[id];
      if (isConcreteMode(stored)) return stored;
      if (stored === 'inherit') return undefined;
      return hasSavedOrder(id) ? 'manual' : undefined;
    };

    // Resolve against the proposed Custom choice before writing it, even when the
    // target space itself previously inherited its mode.
    const resolveMode = (
      id: string,
      inheritFrom?: readonly string[],
      manualId?: string
    ): { source: string; mode: RoomSortMode } | undefined => {
      for (const candidate of inheritFrom ? [id, ...inheritFrom] : [id]) {
        const mode = candidate === manualId ? 'manual' : explicitModeOf(candidate);
        if (mode) return { source: candidate, mode };
      }
      return undefined;
    };
    const modeOf = (id: string, inheritFrom?: readonly string[]): RoomSortMode =>
      resolveMode(id, inheritFrom)?.mode ?? 'name';

    return {
      orderOf: (id, roomIds) => applyRoomOrder(roomIds, lists[id]),
      modeOf,
      hasExplicitMode: (id) => explicitModeOf(id) !== undefined,
      showTimes,
      hasSavedOrder,
      save: (id, order) => write({ lists: { [id]: order }, modes: { [id]: 'manual' } }),
      saveSubspaces: (id, order) => {
        const visible = new Set(order);
        const remaining = order.values();
        // Leave hidden subspaces in their saved slots, replacing only visible entries.
        const merged = (lists[id] ?? []).map((spaceId) =>
          visible.has(spaceId) ? (remaining.next().value ?? spaceId) : spaceId
        );
        write({ lists: { [id]: [...merged, ...remaining] } });
      },
      setMode: (id, mode, currentOrder, sections) => {
        const lists: Record<string, readonly string[]> = {};
        const modes: Record<string, StoredRoomSortMode> = { [id]: mode };
        if (mode === 'manual') {
          if (!hasSavedOrder(id) && currentOrder && currentOrder.length > 0) {
            lists[id] = currentOrder;
          }
          sections?.forEach(({ spaceId, inheritFrom, orderedTop }) => {
            if (spaceId === id || orderedTop.length === 0 || hasSavedOrder(spaceId)) return;
            if (resolveMode(spaceId, inheritFrom, id)?.source !== id) return;
            lists[spaceId] = orderedTop;
            modes[spaceId] = 'inherit';
          });
        }
        write({
          modes,
          ...(Object.keys(lists).length > 0 ? { lists } : undefined),
        });
      },
      setShowTimes: (show) => write({ showTimes: show }),
      resetSubspaceOverride: (id) => {
        const nextMode: StoredRoomSortMode | undefined = hasSavedOrder(id) ? 'inherit' : undefined;
        if (modes[id] !== nextMode) write({ modes: { [id]: nextMode } });
      },
      appendRoom: (id, visibleRoomIds, roomId, inheritFrom) => {
        if (modeOf(id, inheritFrom) !== 'manual') return;
        const savedList = lists[id];
        if (savedList) {
          write({ lists: { [id]: appendRoomOrder(savedList, visibleRoomIds, roomId) } });
        }
      },
    };
  }, [lists, modes, showTimes, write]);
};
