import { afterEach, expect, it, vi } from 'vitest';
import { dateTimePresetTime } from './dateTimePresets';

afterEach(() => vi.unstubAllEnvs());

it('resolves the four shared presets from a Friday afternoon', () => {
  const now = new Date(2026, 10, 13, 15, 30);
  expect(dateTimePresetTime('inOneHour', now)).toEqual(new Date(2026, 10, 13, 16, 30));
  expect(dateTimePresetTime('inThreeHours', now)).toEqual(new Date(2026, 10, 13, 18, 30));
  expect(dateTimePresetTime('tomorrow', now)).toEqual(new Date(2026, 10, 14, 9));
  expect(dateTimePresetTime('nextMonday', now)).toEqual(new Date(2026, 10, 16, 9));
});

it('goes to the following Monday on a Monday, even before 09:00 and across a year boundary', () => {
  expect(dateTimePresetTime('nextMonday', new Date(2026, 11, 28, 8))).toEqual(
    new Date(2027, 0, 4, 9)
  );
});

it('goes to the next day on a Sunday', () => {
  expect(dateTimePresetTime('nextMonday', new Date(2026, 10, 15, 22))).toEqual(
    new Date(2026, 10, 16, 9)
  );
});

it('keeps calendar presets at 09:00 and measures relative presets in elapsed time across spring-forward', () => {
  vi.stubEnv('TZ', 'America/New_York');
  const saturday = new Date(2026, 2, 7, 9);
  expect(dateTimePresetTime('tomorrow', saturday).toISOString()).toBe('2026-03-08T13:00:00.000Z');
  expect(dateTimePresetTime('nextMonday', saturday).toISOString()).toBe('2026-03-09T13:00:00.000Z');
  const beforeJump = new Date(2026, 2, 8, 1, 30);
  expect(dateTimePresetTime('inOneHour', beforeJump)).toEqual(new Date(2026, 2, 8, 3, 30));
  expect(dateTimePresetTime('inThreeHours', beforeJump)).toEqual(new Date(2026, 2, 8, 5, 30));
});

it('keeps calendar presets at 09:00 across fall-back', () => {
  vi.stubEnv('TZ', 'Europe/Amsterdam');
  const tomorrow = dateTimePresetTime('tomorrow', new Date(2026, 9, 24, 15));
  const monday = dateTimePresetTime('nextMonday', new Date(2026, 9, 23, 15));
  expect(tomorrow.toISOString()).toBe('2026-10-25T08:00:00.000Z');
  expect(monday.toISOString()).toBe('2026-10-26T08:00:00.000Z');
});
