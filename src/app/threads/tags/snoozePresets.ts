export type SnoozePresetId = 'inOneHour' | 'inThreeHours' | 'tomorrow' | 'nextMonday';

const HOUR_MS = 60 * 60 * 1000;
const MONDAY = 1;
const WAKE_HOUR = 9;

/**
 * The picker's preset times from `now`, in local time. The two 09:00 presets are built from the
 * calendar fields, so a daylight-saving change between now and then keeps them at 09:00.
 */
export const snoozePresets = (now: Date): { id: SnoozePresetId; until: Date }[] => {
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  // Days to the next Monday; a Monday goes to the one after.
  const toMonday = (MONDAY - now.getDay() + 7) % 7 || 7;
  return [
    { id: 'inOneHour', until: new Date(now.getTime() + HOUR_MS) },
    { id: 'inThreeHours', until: new Date(now.getTime() + 3 * HOUR_MS) },
    { id: 'tomorrow', until: new Date(year, month, day + 1, WAKE_HOUR) },
    { id: 'nextMonday', until: new Date(year, month, day + toMonday, WAKE_HOUR) },
  ];
};
