import { minutesToMs } from './time';

const relativeMinutes = { inOneHour: 60, inThreeHours: 180 } as const;
type RelativePresetId = keyof typeof relativeMinutes;
export type DateTimePresetId = RelativePresetId | 'tomorrow' | 'nextMonday';

export const isRelativeDateTimePreset = (id: DateTimePresetId): id is RelativePresetId =>
  id in relativeMinutes;

export function dateTimePresetTime(id: DateTimePresetId, now: Date): Date {
  if (isRelativeDateTimePreset(id))
    return new Date(now.getTime() + minutesToMs(relativeMinutes[id]));
  // Calendar days keep 09:00 across DST; a Monday goes to the one after.
  const days = id === 'tomorrow' ? 1 : (1 - now.getDay() + 7) % 7 || 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9);
}
