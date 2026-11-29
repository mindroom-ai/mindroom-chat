import { useEffect, useState } from 'react';
import type { ThreadTimeFilter } from '../../event-store/threads/roomThreadOverviewModel';
import { DAY_MS } from '../../event-store/threads/threadTimeFilter';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** Both comparisons change at activity + window + 1ms. No timer runs without a time filter. */
export function useThreadTimeNow(
  time: ThreadTimeFilter | undefined,
  activity: readonly (number | undefined)[],
  paused: boolean
): number {
  const [tick, setTick] = useState(0);
  const now = time ? Math.max(Date.now(), tick) : 0;
  const windowMs = (time?.days ?? 0) * DAY_MS;
  let wake = Infinity;
  if (time && !paused) {
    for (const ts of activity) {
      if (ts === undefined) continue;
      const boundary = ts + windowMs + 1;
      if (boundary > now && boundary < wake) wake = boundary;
    }
  }
  useEffect(() => {
    if (!Number.isFinite(wake)) return undefined;
    const timer = setTimeout(
      () => setTick(Date.now()),
      Math.min(Math.max(0, wake - Date.now()), MAX_TIMEOUT_MS)
    );
    return () => clearTimeout(timer);
  }, [wake, tick]);
  return now;
}
