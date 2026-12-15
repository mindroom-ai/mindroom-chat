import { atomFamily } from 'jotai-family';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../lib/state/atomWithLocalStorage';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  getStorageKeysSafe,
  removeStorageItemSafe,
} from '../lib/safeLocalStorage';
import { resolveKnownRoomId } from './useResolvedRoomIdOrAlias';

const ROOM_VIEW_MODE = 'roomViewMode';

export type RoomViewMode = 'compact' | 'threaded' | 'classic';

/** The focused room destination can show the timeline without changing the saved view. */
export const isRoomTimelineFocus = (
  mx: MatrixClient,
  roomId: string,
  roomIdOrAlias: string | undefined,
  search: URLSearchParams
): boolean =>
  search.get('focusRoomTimeline') === '1' &&
  search.get('focusEvent') === '1' &&
  !search.has('threadId') &&
  resolveKnownRoomId(mx, roomIdOrAlias) === roomId;

export const focusedRoomViewMode = (viewMode: RoomViewMode, focus?: boolean): RoomViewMode =>
  focus && viewMode === 'compact' ? 'threaded' : viewMode;

export const DEFAULT_ROOM_VIEW_MODE: RoomViewMode = 'compact';
export const ROOM_VIEW_MODES: readonly RoomViewMode[] = ['compact', 'threaded', 'classic'];

/** A saved choice overrides the room view's toolbar default. */
export const roomThreadFilterBarHidden = (mode: RoomViewMode, stored: boolean | undefined) =>
  stored ?? mode === 'threaded';

/** A direct message between people offers no modes: it always shows Threads. */
export const getAvailableRoomViewModes = (humanDirectRoom: boolean): readonly RoomViewMode[] => {
  if (humanDirectRoom) return [];
  return ROOM_VIEW_MODES;
};

export const sanitizeRoomViewMode = (value: unknown): RoomViewMode => {
  // Legacy 'normal' (pre 2026-05-10 rename) intentionally falls through to the
  // default: it was the storage default at the time and the old two-state
  // toggle materialized it on any round trip, so it does not encode a real
  // per-room choice of the threaded view.
  if (value === 'compact' || value === 'threaded' || value === 'classic') return value;
  return DEFAULT_ROOM_VIEW_MODE;
};

const getLegacyRoomViewModeStorageKey = (roomId: string): string => `${ROOM_VIEW_MODE}:${roomId}`;

export const getRoomViewModeStorageKey = (sessionId: string, roomId: string): string =>
  `${ROOM_VIEW_MODE}:${sessionId}:${roomId}`;

export const getStoredRoomViewMode = (sessionId: string, roomId: string): RoomViewMode => {
  const key = getRoomViewModeStorageKey(sessionId, roomId);
  const legacyKey = getLegacyRoomViewModeStorageKey(roomId);
  const storage = getSafeLocalStorage();
  if (getStorageItemSafe(storage, key) !== null) {
    return sanitizeRoomViewMode(getLocalStorageItem<unknown>(key, DEFAULT_ROOM_VIEW_MODE));
  }
  if (getStorageItemSafe(storage, legacyKey) === null) return DEFAULT_ROOM_VIEW_MODE;

  const migrated = sanitizeRoomViewMode(
    getLocalStorageItem<unknown>(legacyKey, DEFAULT_ROOM_VIEW_MODE)
  );
  if (setLocalStorageItem(key, migrated)) removeStorageItemSafe(storage, legacyKey);
  return migrated;
};

/** Whether the reader chose a view for the room; a room without a choice opens in its default. */
export const hasStoredRoomViewMode = (sessionId: string, roomId: string): boolean => {
  const storage = getSafeLocalStorage();
  return [
    getRoomViewModeStorageKey(sessionId, roomId),
    getLegacyRoomViewModeStorageKey(roomId),
  ].some(
    (key) =>
      getStorageItemSafe(storage, key) !== null &&
      ROOM_VIEW_MODES.includes(getLocalStorageItem<unknown>(key, null) as RoomViewMode)
  );
};

/** A room with an agent opens as Compact cards, a room of people as Threads in the order sent. */
export const getDefaultRoomViewMode = (hasMindroomAgent: boolean): RoomViewMode =>
  hasMindroomAgent ? 'compact' : 'threaded';

const createRoomViewModeAtomFamily = (sessionId: string) =>
  atomFamily((roomId: string) => {
    const storageKey = getRoomViewModeStorageKey(sessionId, roomId);
    return atomWithLocalStorage<RoomViewMode>(
      storageKey,
      () => getStoredRoomViewMode(sessionId, roomId),
      setLocalStorageItem
    );
  });

const roomViewModeAtomFamilies = new Map<string, ReturnType<typeof createRoomViewModeAtomFamily>>();

export const roomViewModeAtomFamily = (sessionId: string, roomId: string) => {
  let family = roomViewModeAtomFamilies.get(sessionId);
  if (!family) {
    family = createRoomViewModeAtomFamily(sessionId);
    roomViewModeAtomFamilies.set(sessionId, family);
  }
  return family(roomId);
};

export const clearRoomViewModeStore = (sessionId: string): void => {
  const storage = getSafeLocalStorage();
  const storagePrefix = `${ROOM_VIEW_MODE}:${sessionId}:`;
  getStorageKeysSafe(storage)
    .filter((key) => key.startsWith(storagePrefix))
    .forEach((key) => removeStorageItemSafe(storage, key));
  roomViewModeAtomFamilies.delete(sessionId);
};
