// Use local noon for calendar arithmetic, independent of daylight savings and UTC conversion.
export const localDate = (year: number, month: number, day: number): Date => {
  const date = new Date(2000, 0, 1, 12);
  // The multi-argument Date constructor treats the years 0 through 99 as 1900 through 1999.
  date.setFullYear(year, month, day);
  return date;
};

export const sameMonth = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();

export const isoDay = (date: Date): string =>
  [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');

const localValuePattern =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?))?$/;

export const parseLocalValue = (value: string, mode: 'date' | 'datetime' | undefined) => {
  const match = localValuePattern.exec(value);
  if (!match) return undefined;
  const [, year, month, day, time] = match;
  if (!Number(year) || (mode === 'datetime') !== Boolean(time)) return undefined;
  const date = localDate(Number(year), Number(month) - 1, Number(day));
  return isoDay(date) === `${year}-${month}-${day}` ? { date, time } : undefined;
};

export function formatLocalValue(
  value: string,
  mode: 'date' | 'datetime' | undefined,
  locale: string
): string {
  const parsed = parseLocalValue(value, mode);
  if (!parsed) return value;
  const { date, time } = parsed;
  // Native date values have no time zone. UTC preserves the wall time even in DST gaps.
  const wallTime = new Date(0);
  wallTime.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  if (time) wallTime.setUTCHours(Number(time.slice(0, 2)), Number(time.slice(3, 5)));
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: time ? 'short' : undefined,
      timeZone: 'UTC',
    }).format(wallTime);
  } catch {
    return value;
  }
}

export const firstCalendarDay = localDate(1, 0, 1);
export const lastCalendarDay = localDate(9999, 11, 31);

export const clampDay = (day: Date, earliest: Date, latest: Date): Date =>
  day < earliest ? earliest : day > latest ? latest : day;

const padTime = (value: number) => String(value).padStart(2, '0');

/** A local wall time to the minute. This value does not identify a UTC offset in an overlap. */
export const formatDateTimeLocalValue = (date: Date): string =>
  `${isoDay(date)}T${padTime(date.getHours())}:${padTime(date.getMinutes())}`;

/** Resolve wall time in the local zone, rejecting skipped times. An overlap uses the first instant. */
export function parseDateTimeLocalValue(value: string): Date | undefined {
  const parsed = parseLocalValue(value, 'datetime');
  const time = parsed?.time;
  if (!parsed || !time || value[10] !== 'T' || time.length > 8) return undefined;
  const [hours = 0, minutes = 0, seconds = 0] = time.split(':').map(Number);
  const { date } = parsed;
  date.setHours(hours, minutes, seconds, 0);
  return formatDateTimeLocalValue(date) === value.slice(0, 16) && date.getSeconds() === seconds
    ? date
    : undefined;
}
