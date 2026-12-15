import { dateTimePresetTime, isRelativeDateTimePreset } from '../../lib/dateTimePresets';
import { minutesToMs } from '../../lib/time';

export const PRESET_IDS = [
  'inTwentyMinutes',
  'inOneHour',
  'inThreeHours',
  'tomorrow',
  'nextMonday',
] as const;
export type ReminderPresetId = (typeof PRESET_IDS)[number];

export const isRelativePreset = (id: ReminderPresetId): boolean =>
  id === 'inTwentyMinutes' || isRelativeDateTimePreset(id);

export const reminderPresetTime = (id: ReminderPresetId, now: Date): Date =>
  id === 'inTwentyMinutes'
    ? new Date(now.getTime() + minutesToMs(20))
    : dateTimePresetTime(id, now);

export const formatReminderTime = (date: Date, locale?: string) =>
  new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
