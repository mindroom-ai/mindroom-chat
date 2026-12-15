import { formatDateTimeLocalValue, parseDateTimeLocalValue } from '../../lib/localDate';
import { afterEach, expect, it, vi } from 'vitest';
import { formatReminderTime, reminderPresetTime } from './reminderPresets';

afterEach(() => vi.unstubAllEnvs());

it('keeps tomorrow and Monday at local 09:00 across DST', () => {
  vi.stubEnv('TZ', 'America/New_York');
  const now = new Date(2026, 2, 7, 9);
  expect(reminderPresetTime('tomorrow', now).toISOString()).toBe('2026-03-08T13:00:00.000Z');
  expect(reminderPresetTime('nextMonday', now).toISOString()).toBe('2026-03-09T13:00:00.000Z');
  expect(formatReminderTime(now, 'en-US')).toContain('EST');
  expect(formatReminderTime(reminderPresetTime('tomorrow', now), 'en-US')).toContain('EDT');
  expect(parseDateTimeLocalValue('2026-03-08T02:30')).toBeUndefined();
});

it('goes to the following Monday when today is Monday, even before 9 AM', () => {
  const monday = new Date(2026, 11, 28, 8);
  expect(formatDateTimeLocalValue(reminderPresetTime('nextMonday', monday))).toBe(
    '2027-01-04T09:00'
  );
  expect(reminderPresetTime('inTwentyMinutes', monday).getTime() - monday.getTime()).toBe(
    20 * 60_000
  );
});

it.each([
  '',
  '2026-02-29T09:00',
  '2026-02-30T09:00',
  '2026-04-31T00:00',
  '2026-12-30T24:00',
  '2026-12-30T09:60',
  '2026-12-30T09:00Z',
  '2026-12-30T09:00:60',
])('rejects invalid datetime-local %j', (value) => {
  expect(parseDateTimeLocalValue(value)).toBeUndefined();
});

it('round-trips local calendar fields without UTC conversion', () => {
  const value = '2028-02-29T09:25';
  const date = parseDateTimeLocalValue(value);
  expect(date).toEqual(new Date(2028, 1, 29, 9, 25));
  expect(formatDateTimeLocalValue(date!)).toBe(value);
});
