// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { mirrorPlacement } from '../ui/directional';
import { measureThreadPeekPlacement } from './threadPeekGeometry';

const measure = (y: number, { width = 1440, height = 900, left = 460 } = {}) => {
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
  const table = document.createElement('table');
  const link = document.createElement('a');
  table.append(link);
  vi.spyOn(table, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, 220, 300, 340));
  return measureThreadPeekPlacement(link, new DOMRect(left + 85, y, 48, 20));
};

afterEach(() => {
  document.documentElement.removeAttribute('dir');
  vi.unstubAllGlobals();
});

it('starts a side peek at the row when it can grow to full height below', () => {
  const placement = measure(250);
  expect(placement).toMatchObject({ position: 'Right', align: 'Start', maxBlockSize: 400 });
  expect(placement.anchor).toMatchObject({ top: 250, right: 760 });
});

it('keeps the bottom near a low RTL opener as the side peek grows upward', () => {
  document.documentElement.dir = 'rtl';
  const placement = measure(522);
  expect(mirrorPlacement(placement, true)).toEqual({ position: 'Left', align: 'End' });
  expect(placement.anchor).toMatchObject({ bottom: 542, left: 460 });
  expect(placement.maxBlockSize).toBe(400);
});

it('does not assign a negative height when neither vertical side has usable room', () => {
  expect(measure(8, { width: 660, height: 34, left: 40 }).maxBlockSize).toBe(0);
});
