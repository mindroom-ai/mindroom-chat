import { afterEach, expect, it, vi } from 'vitest';
import { formatReminderTime, reminderPresetTime } from './reminderPresets';

afterEach(() => vi.unstubAllEnvs());

it('includes the local offset name in the reminder readout', () => {
  vi.stubEnv('TZ', 'America/New_York');
  expect(formatReminderTime(new Date(2026, 2, 7, 9), 'en-US')).toContain('EST');
  expect(formatReminderTime(new Date(2026, 2, 8, 9), 'en-US')).toContain('EDT');
});

it('supports the reminder-only twenty-minute preset', () => {
  const now = new Date(2026, 11, 28, 8);
  expect(reminderPresetTime('inTwentyMinutes', now)).toEqual(new Date(2026, 11, 28, 8, 20));
});
