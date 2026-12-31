import { useEffect, useReducer } from 'react';
import { useAppLanguageCode } from './useAppLanguageCode';
import { subscribeRelativeTimeClock } from '../lib/hooks/useLiveClock';
import {
  daysToMs,
  formatCompactRelativeTime,
  formatRelativeTime,
  hoursToMs,
  minutesToMs,
  secondsToMs,
} from '../lib/time';

export { subscribeRelativeTimeClock };

type RelativeTimeFormat = 'relative' | 'compact';

// Zero denotes a one-shot wakeup, independent of the remaining delay.
const getRelativeTimeCadence = (ageMs: number, format: RelativeTimeFormat): number => {
  if (ageMs < secondsToMs(60)) return format === 'compact' ? 0 : secondsToMs(1);
  if (ageMs < hoursToMs(1)) return secondsToMs(10);
  if (ageMs < daysToMs(1)) return minutesToMs(1);
  return format === 'relative' || ageMs < daysToMs(7) ? minutesToMs(5) : -1;
};

const getCompactMinuteDelay = (ageMs: number): number =>
  Math.max(1, secondsToMs(60) - Math.max(0, ageMs));

export const getRelativeTimeUpdateInterval = (
  ts: number,
  now = Date.now(),
  format: RelativeTimeFormat = 'relative'
): number => {
  const ageMs = now - ts;
  const cadence = getRelativeTimeCadence(ageMs, format);
  return cadence === 0 ? getCompactMinuteDelay(ageMs) : cadence;
};

// `relative` reads "2d ago"; `compact` drops the suffix ("2d") and shows a date after a week.
export const useRelativeTime = (
  ts: number | undefined,
  format: RelativeTimeFormat = 'relative'
): string => {
  const language = useAppLanguageCode();
  const formatTime = format === 'compact' ? formatCompactRelativeTime : formatRelativeTime;
  const [, refresh] = useReducer((revision: number) => revision + 1, 0);
  const cadence = ts === undefined ? -1 : getRelativeTimeCadence(Date.now() - ts, format);
  const relativeTime = ts === undefined ? '' : formatTime(ts, language);

  useEffect(() => {
    if (ts === undefined) return undefined;

    const refreshIfChanged = (): boolean => {
      if (
        getRelativeTimeCadence(Date.now() - ts, format) === cadence &&
        formatTime(ts, language) === relativeTime
      )
        return false;
      refresh();
      return true;
    };

    // Catch up if a boundary passed before setup or while this tree was hidden.
    if (refreshIfChanged() || cadence < 0) return undefined;
    if (cadence > 0) return subscribeRelativeTimeClock(cadence, refreshIfChanged);

    let timeoutId: number;
    const scheduleMinute = () => {
      timeoutId = window.setTimeout(
        () => {
          if (!refreshIfChanged()) scheduleMinute();
        },
        getCompactMinuteDelay(Date.now() - ts)
      );
    };
    scheduleMinute();
    return () => window.clearTimeout(timeoutId);
  }, [cadence, format, formatTime, language, relativeTime, ts]);

  return relativeTime;
};
