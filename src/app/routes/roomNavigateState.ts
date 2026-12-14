import type { Location } from 'react-router-dom';
import { isRecord } from '../lib/isRecord';
import { decodeRouteParam } from './pathUtils';

export const ROOM_THREAD_EXIT_TARGET_STATE_KEY = '__roomThreadExitTarget';
const PENDING_THREAD_ORIGIN_STATE_KEY = '__pendingThreadOrigin';
const ROOM_THREAD_EXIT_TARGET_STORAGE_PREFIX = 'mindroom.roomThreadExitTarget:';

export type RoomThreadExitTarget = {
  roomId: string;
  threadId: string;
  exitPath?: string;
  useHistoryBack?: boolean;
  /** The account that opened the thread; a target recorded before accounts were named has none. */
  sessionId?: string;
  /** Whether leaving this thread should return to its origin page (e.g., Space All threads). */
  returnToOrigin?: boolean;
  /** The router index of the overview, which survives a reload of the thread. */
  overviewHistoryIndex?: number;
};

/** Carries the overview only while a room event URL is being resolved. Never cached. */
export type PendingThreadOrigin = {
  roomId: string;
  eventId: string;
  exitPath: string;
  overviewHistoryIndex?: number;
  useHistoryBack?: boolean;
  sessionId?: string;
};

const roomThreadExitTargetMemory = new Map<string, RoomThreadExitTarget>();

export type HomeRoomReveal = 'default' | 'preserve' | 'reveal';

/** The dock keeps scroll; a palette/search jump reveals even the same room. */
export const preserveHomeRoomsScrollState = { homeRoomReveal: 'preserve' } as const;
export const revealHomeRoomOptions = { state: { homeRoomReveal: 'reveal' } } as const;

export const getHomeRoomReveal = (state: unknown): HomeRoomReveal => {
  const intent = isRecord(state) ? state.homeRoomReveal : undefined;
  return intent === 'preserve' || intent === 'reveal' ? intent : 'default';
};

const getHistoryEntryKey = (historyState: unknown): string | undefined => {
  if (!isRecord(historyState)) return undefined;
  const key = historyState.key;
  return typeof key === 'string' && key.length > 0 ? key : undefined;
};

const readHistoryIndex = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export const getRouterHistoryIndex = (state: unknown): number | undefined =>
  isRecord(state) ? readHistoryIndex(state.idx) : undefined;

const readOverviewHistoryIndex = (state: Record<string, unknown>) => {
  const index = readHistoryIndex(state.overviewHistoryIndex);
  return index === undefined ? {} : { overviewHistoryIndex: index };
};

const getStoredRoomThreadExitTarget = (entryKey: string): RoomThreadExitTarget | undefined => {
  const memoryTarget = roomThreadExitTargetMemory.get(entryKey);
  if (memoryTarget) return memoryTarget;

  try {
    const storedValue = window.sessionStorage?.getItem(
      `${ROOM_THREAD_EXIT_TARGET_STORAGE_PREFIX}${entryKey}`
    );
    if (!storedValue) return undefined;

    const parsedValue = JSON.parse(storedValue);
    if (!isRecord(parsedValue)) return undefined;
    const roomId = parsedValue.roomId;
    const threadId = parsedValue.threadId;
    if (typeof roomId !== 'string' || typeof threadId !== 'string') return undefined;
    const exitPath = typeof parsedValue.exitPath === 'string' ? parsedValue.exitPath : undefined;
    const useHistoryBack =
      typeof parsedValue.useHistoryBack === 'boolean' ? parsedValue.useHistoryBack : true;
    const sessionId = typeof parsedValue.sessionId === 'string' ? parsedValue.sessionId : undefined;

    const target: RoomThreadExitTarget = {
      roomId,
      threadId,
      exitPath,
      useHistoryBack,
      sessionId,
      ...(parsedValue.returnToOrigin === true ? { returnToOrigin: true } : {}),
      ...readOverviewHistoryIndex(parsedValue),
    };
    roomThreadExitTargetMemory.set(entryKey, target);
    return target;
  } catch {
    return undefined;
  }
};

export const setRoomThreadExitTargetForHistoryState = (
  historyState: unknown,
  target: RoomThreadExitTarget
): boolean => {
  const entryKey = getHistoryEntryKey(historyState);
  if (!entryKey) return false;

  roomThreadExitTargetMemory.set(entryKey, target);
  try {
    window.sessionStorage?.setItem(
      `${ROOM_THREAD_EXIT_TARGET_STORAGE_PREFIX}${entryKey}`,
      JSON.stringify(target)
    );
  } catch {
    // Best-effort cache only; in-memory storage still works for the current session.
  }

  return true;
};

export const withRoomThreadExitTargetState = (
  state: unknown,
  target: RoomThreadExitTarget
): Record<string, unknown> => ({
  ...(isRecord(state) ? state : {}),
  [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: target,
});

export const getRoomThreadExitTargetFromHistoryState = (
  historyState: unknown
): RoomThreadExitTarget | undefined => {
  if (isRecord(historyState)) {
    const userState = historyState.usr;
    if (isRecord(userState)) {
      const target = userState[ROOM_THREAD_EXIT_TARGET_STATE_KEY];
      if (isRecord(target)) {
        const roomId = target.roomId;
        const threadId = target.threadId;
        const exitPath = typeof target.exitPath === 'string' ? target.exitPath : undefined;
        const useHistoryBack =
          typeof target.useHistoryBack === 'boolean' ? target.useHistoryBack : true;
        const sessionId = typeof target.sessionId === 'string' ? target.sessionId : undefined;

        if (typeof roomId === 'string' && typeof threadId === 'string') {
          return {
            roomId,
            threadId,
            exitPath,
            useHistoryBack,
            sessionId,
            ...(target.returnToOrigin === true ? { returnToOrigin: true } : {}),
            ...readOverviewHistoryIndex(target),
          };
        }
      }
    }
  }

  const entryKey = getHistoryEntryKey(historyState);
  if (!entryKey) return undefined;
  return getStoredRoomThreadExitTarget(entryKey);
};

export const getLocationRoomThreadExitTarget = (
  location: Location
): RoomThreadExitTarget | undefined => {
  const target = getRoomThreadExitTargetFromHistoryState({
    key: location.key,
    usr: location.state,
  });
  if (target) return target;
  const browserState: unknown = typeof window === 'undefined' ? undefined : window.history?.state;
  return getHistoryEntryKey(browserState) === location.key
    ? getRoomThreadExitTargetFromHistoryState(browserState)
    : undefined;
};

export const withPendingThreadOriginState = (
  state: unknown,
  origin: PendingThreadOrigin
): Record<string, unknown> => ({
  ...(isRecord(state) ? state : {}),
  [PENDING_THREAD_ORIGIN_STATE_KEY]: origin,
});

export const withoutPendingThreadOriginState = (state: unknown): Record<string, unknown> => {
  const { [PENDING_THREAD_ORIGIN_STATE_KEY]: _pending, ...rest } = isRecord(state) ? state : {};
  return rest;
};

export const getPendingThreadOriginFromHistoryState = (
  historyState: unknown
): PendingThreadOrigin | undefined => {
  if (!isRecord(historyState) || !isRecord(historyState.usr)) return undefined;
  const origin = historyState.usr[PENDING_THREAD_ORIGIN_STATE_KEY];
  if (!isRecord(origin)) return undefined;
  const { roomId, eventId, exitPath, useHistoryBack, sessionId } = origin;
  if (typeof roomId !== 'string' || typeof eventId !== 'string' || typeof exitPath !== 'string') {
    return undefined;
  }
  return {
    roomId,
    eventId,
    exitPath,
    useHistoryBack: typeof useHistoryBack === 'boolean' ? useHistoryBack : undefined,
    sessionId: typeof sessionId === 'string' ? sessionId : undefined,
    ...readOverviewHistoryIndex(origin),
  };
};

/** Match the routed event, not the eventual thread permalink (a root or edit can change it). */
export const getRoutedPendingThreadOrigin = (
  location: Location
): PendingThreadOrigin | undefined => {
  const origin = getPendingThreadOriginFromHistoryState({ usr: location.state });
  const eventId = decodeRouteParam(location.pathname.split('/')[3] ?? '');
  return eventId && origin?.eventId === eventId ? origin : undefined;
};
