const relativeMinutes = { inTwentyMinutes: 20, inOneHour: 60, inThreeHours: 180 } as const;
export const PRESET_IDS = [
  'inTwentyMinutes',
  'inOneHour',
  'inThreeHours',
  'tomorrow',
  'nextMonday',
] as const;
export type ReminderPresetId = (typeof PRESET_IDS)[number];

export const isRelativePreset = (id: ReminderPresetId): id is keyof typeof relativeMinutes =>
  id !== 'tomorrow' && id !== 'nextMonday';

export function reminderPresetTime(id: ReminderPresetId, now: Date): Date {
  if (isRelativePreset(id)) return new Date(now.getTime() + relativeMinutes[id] * 60_000);
  // Calendar days, not 24-hour increments: both presets stay at 09:00 across DST.
  const days = id === 'tomorrow' ? 1 : (1 - now.getDay() + 7) % 7 || 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9);
}

const pad = (value: number) => String(value).padStart(2, '0');
export const formatDateTimeLocalValue = (date: Date): string =>
  `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;

export function parseDateTimeLocalValue(value: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return undefined;
  const [, y, m, d, h, min, s] = match;
  const year = Number(y);
  const seconds = Number(s ?? 0);
  if (year < 1) return undefined;
  const date = new Date(0);
  date.setFullYear(year, Number(m) - 1, Number(d));
  date.setHours(Number(h), Number(min), seconds, 0);
  // Check calendar rollovers and local times skipped at the spring DST transition.
  return formatDateTimeLocalValue(date) === value.slice(0, 16) && date.getSeconds() === seconds
    ? date
    : undefined;
}

export const formatReminderTime = (date: Date, locale?: string) =>
  new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
