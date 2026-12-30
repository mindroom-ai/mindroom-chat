import type { Location } from 'react-router-dom';
import { isRecord } from '../lib/isRecord';
import { decodeRouteParam } from './pathUtils';

export const ROOM_THREAD_EXIT_TARGET_STATE_KEY = '__roomThreadExitTarget';
const PREVIOUS_THREADS_STATE_KEY = '__previousThreads';
const PENDING_THREAD_ORIGIN_STATE_KEY = '__pendingThreadOrigin';
const ROOM_THREAD_EXIT_TARGET_STORAGE_PREFIX = 'mindroom.roomThreadExitTarget:';

export type RoomThreadExitTarget = {
  roomId: string;
  threadId: string;
  exitPath?: string;
  useHistoryBack?: boolean;
  /** A swipe restored this visit in a different history slot. Its recorded path wins. */
  useRecordedExit?: true;
  /** The account that opened the thread; a target recorded before accounts were named has none. */
  sessionId?: string;
  /** Whether leaving this thread should return to its origin page (e.g., Space All threads). */
  returnToOrigin?: boolean;
  /** A side question replaces its draft, keeping the exact source entry one step back. */
  returnToForkSource?: true;
  /** The router index of the overview, which survives a reload of the thread. */
  overviewHistoryIndex?: number;
  /** The opening overview card's scroll-anchor key, which includes the room. */
  overviewCard?: string;
};

export type PreviousThreadFrame = {
  roomId: string;
  threadId: string;
  path: string;
  sessionId: string;
  state: unknown;
};

const isPreviousThreadFrame = (frame: unknown): frame is PreviousThreadFrame =>
  isRecord(frame) &&
  typeof frame.roomId === 'string' &&
  typeof frame.threadId === 'string' &&
  typeof frame.sessionId === 'string' &&
  typeof frame.path === 'string' &&
  /^\/(?![\\/])/.test(frame.path);

export const getPreviousThreads = (state: unknown): PreviousThreadFrame[] => {
  const frames = isRecord(state) ? state[PREVIOUS_THREADS_STATE_KEY] : undefined;
  return Array.isArray(frames) ? frames.filter(isPreviousThreadFrame) : [];
};

export const withPreviousThreads = (state: unknown, frames: PreviousThreadFrame[]) => {
  const { [PREVIOUS_THREADS_STATE_KEY]: _frames, ...rest } = isRecord(state) ? state : {};
  return frames.length ? { ...rest, [PREVIOUS_THREADS_STATE_KEY]: frames.slice(0, 20) } : rest;
};

/** Carries the overview only while a room event URL is being resolved. Never cached. */
export type PendingThreadOrigin = {
  roomId: string;
  eventId: string;
  exitPath: string;
  overviewHistoryIndex?: number;
  overviewCard?: string;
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

const readRoomThreadExitTarget = (value: unknown): RoomThreadExitTarget | undefined => {
  if (!isRecord(value)) return undefined;
  const { roomId, threadId } = value;
  if (typeof roomId !== 'string' || typeof threadId !== 'string') return undefined;
  return {
    roomId,
    threadId,
    exitPath: typeof value.exitPath === 'string' ? value.exitPath : undefined,
    useHistoryBack: typeof value.useHistoryBack === 'boolean' ? value.useHistoryBack : true,
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : undefined,
    ...(value.useRecordedExit === true ? { useRecordedExit: true } : {}),
    ...(value.returnToOrigin === true ? { returnToOrigin: true } : {}),
    ...(value.returnToForkSource === true ? { returnToForkSource: true } : {}),
    ...readOverviewHistoryIndex(value),
    ...(typeof value.overviewCard === 'string' && { overviewCard: value.overviewCard }),
  };
};

const getStoredRoomThreadExitTarget = (entryKey: string): RoomThreadExitTarget | undefined => {
  const memoryTarget = roomThreadExitTargetMemory.get(entryKey);
  if (memoryTarget) return memoryTarget;

  try {
    const storedValue = window.sessionStorage?.getItem(
      `${ROOM_THREAD_EXIT_TARGET_STORAGE_PREFIX}${entryKey}`
    );
    if (!storedValue) return undefined;

    const target = readRoomThreadExitTarget(JSON.parse(storedValue));
    if (!target) return undefined;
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
  const userState = isRecord(historyState) ? historyState.usr : undefined;
  const target = isRecord(userState)
    ? readRoomThreadExitTarget(userState[ROOM_THREAD_EXIT_TARGET_STATE_KEY])
    : undefined;
  if (target) return target;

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
    ...(typeof origin.overviewCard === 'string' && { overviewCard: origin.overviewCard }),
  };
};

/** Match the routed event, not the eventual thread permalink (a root or edit can change it). */
export const getRoutedPendingThreadOrigin = (
  location: Location
): PendingThreadOrigin | undefined => {
  const origin = getPendingThreadOriginFromHistoryState({ usr: location.state });
  if (!origin) return undefined;
  const eventId = decodeRouteParam(location.pathname.split('/')[3] ?? '');
  return origin.eventId === eventId ? origin : undefined;
};
