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
  id in relativeMinutes;

export function reminderPresetTime(id: ReminderPresetId, now: Date): Date {
  if (isRelativePreset(id)) return new Date(now.getTime() + relativeMinutes[id] * 60_000);
  // Calendar days, not 24-hour increments: both presets stay at 09:00 across DST.
  const days = id === 'tomorrow' ? 1 : (1 - now.getDay() + 7) % 7 || 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9);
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
