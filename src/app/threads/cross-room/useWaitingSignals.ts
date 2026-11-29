import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useAtomValue } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { hasForegroundWaitingSignal } from '../../event-store/threads/threadWorkflow';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { createExpiryTimer } from '../../matrix/protocol/activeRunsContract';
import { noEntriesAtom, roomEntriesAtom } from './roomThreadEntries';
import { getThreadSignalsReader, subscribeRoomSignals } from './threadSignalsReader';

const COALESCE_MS = 150;
const EMPTY: ReadonlySet<string> = new Set();
const NO_WAITING = { waiting: EMPTY, expiry: undefined };

/** Also usable after readout when the next deadline depends on the current signal version. */
export function useRoomSignalsDeadline(refresh: () => void, nextExpiryTs?: number) {
  useEffect(() => {
    if (nextExpiryTs === undefined || !Number.isFinite(nextExpiryTs)) return undefined;
    const timer = createExpiryTimer(() =>
      Date.now() >= nextExpiryTs ? refresh() : timer.arm(nextExpiryTs)
    );
    timer.arm(nextExpiryTs);
    return timer.clear;
  }, [nextExpiryTs, refresh]);
}

/** Signal-only changes (like an answered approval) need not change the thread index. */
export function useRoomSignalsVersion(
  mx: MatrixClient,
  roomIds: readonly string[],
  {
    enabled,
    coalesceMs = COALESCE_MS,
    nextExpiryTs,
  }: {
    enabled: boolean;
    coalesceMs?: number;
    nextExpiryTs?: number;
  }
) {
  const [version, refresh] = useForceUpdate();
  useEffect(() => {
    if (!enabled) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed =
      coalesceMs === 0
        ? refresh
        : () => {
            timer ??= setTimeout(() => {
              timer = undefined;
              refresh();
            }, coalesceMs);
          };
    const unsubscribe = roomIds.map((roomId) => subscribeRoomSignals(mx, roomId, changed));
    return () => {
      clearTimeout(timer);
      unsubscribe.forEach((stop) => stop());
    };
  }, [enabled, coalesceMs, mx, roomIds, refresh]);
  useRoomSignalsDeadline(refresh, enabled ? nextExpiryTs : undefined);
  return { version, refresh };
}

/** Foreground requests on threads that would otherwise rest in Later. */
export const useWaitingThreadIds = (
  room: Room,
  mx: MatrixClient,
  userId: string | undefined,
  candidateRootIds: readonly string[],
  enabled: boolean
): ReadonlySet<string> => {
  const active = enabled && !!userId && typeof mx?.on === 'function' && candidateRootIds.length > 0;
  const roomIds = useMemo(() => [room.roomId], [room.roomId]);
  const entries = useAtomValue(active ? roomEntriesAtom(room.roomId) : noEntriesAtom);
  const { version, refresh } = useRoomSignalsVersion(mx, roomIds, {
    enabled: active,
    coalesceMs: 0,
  });
  const { waiting, expiry } = useMemo(() => {
    void version;
    if (!active || !userId) return NO_WAITING;
    const now = Date.now();
    const next = new Set<string>();
    let expiry: number | undefined;
    const reader = getThreadSignalsReader(mx);
    for (const id of candidateRootIds) {
      const entry = entries.get(id);
      if (!entry) continue;
      const signals = reader.read(room, entry, userId, now);
      if (!hasForegroundWaitingSignal(signals)) continue;
      next.add(id);
      const { waitsUntil } = signals;
      if (waitsUntil !== undefined && waitsUntil > now)
        expiry = Math.min(expiry ?? Infinity, waitsUntil);
    }
    return { waiting: next, expiry };
  }, [active, candidateRootIds, entries, mx, room, userId, version]);
  useRoomSignalsDeadline(refresh, expiry);

  const previous = useRef(EMPTY);
  const same =
    previous.current.size === waiting.size && [...waiting].every((id) => previous.current.has(id));
  const stable = same ? previous.current : waiting;
  useLayoutEffect(() => {
    previous.current = stable;
  }, [stable]);
  return stable;
};
