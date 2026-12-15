import { afterEach, expect, it, vi } from 'vitest';
import { formatDateTimeLocalValue, parseDateTimeLocalValue } from './localDate';

afterEach(() => vi.unstubAllEnvs());

it.each([
  '',
  '2026-01-05',
  'tomorrow',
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

it('rejects a local time skipped during spring-forward', () => {
  vi.stubEnv('TZ', 'America/New_York');
  expect(parseDateTimeLocalValue('2026-03-08T02:30')).toBeUndefined();
});

it('round-trips local calendar fields without UTC conversion', () => {
  const value = '2028-02-29T09:25';
  const date = parseDateTimeLocalValue(value);
  expect(date).toEqual(new Date(2028, 1, 29, 9, 25));
  expect(formatDateTimeLocalValue(date!)).toBe(value);
});

it('writes local times to the minute and reads them with or without seconds', () => {
  expect(formatDateTimeLocalValue(new Date(2026, 0, 5, 7, 3, 59))).toBe('2026-01-05T07:03');
  expect(parseDateTimeLocalValue('2026-01-05T07:03')).toEqual(new Date(2026, 0, 5, 7, 3));
  expect(parseDateTimeLocalValue('2026-01-05T07:03:30')).toEqual(new Date(2026, 0, 5, 7, 3, 30));
});
