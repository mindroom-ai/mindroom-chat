// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LATEST_ROW_HEIGHT, ROOM_AREA_ATTRIBUTE } from '../ui/styles/threadHeaderInset';
import { useLatestRowHeight } from './useLatestRowHeight';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('shares only the measured terminal tile height and clears it with the view', () => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  const area = document.createElement('div');
  area.setAttribute(ROOM_AREA_ATTRIBUTE, '');
  const list = document.createElement('div');
  area.append(list);
  const listRef = { current: list };
  const virtualizer = {
    measurementsCache: [
      { key: 'message', index: 0, start: 0, size: 120, end: 120, lane: 0 },
      { key: 'edit', index: 1, start: 120, size: 0, end: 120, lane: 0 },
    ],
    itemSizeCache: new Map<string, number>(),
  };
  const currentHeight = () => area.style.getPropertyValue(LATEST_ROW_HEIGHT);
  const { rerender, unmount } = renderHook(
    (enabled) => useLatestRowHeight(virtualizer, listRef, enabled),
    { initialProps: true }
  );
  vi.advanceTimersToNextFrame();
  expect(currentHeight()).toBe('');

  virtualizer.itemSizeCache.set('message', 103.5);
  rerender(true);
  expect(currentHeight()).toBe('');
  vi.advanceTimersToNextFrame();
  expect(currentHeight()).toBe('104px');

  rerender(false);
  vi.advanceTimersToNextFrame();
  expect(currentHeight()).toBe('');

  rerender(true);
  vi.advanceTimersToNextFrame();
  expect(currentHeight()).toBe('104px');
  virtualizer.itemSizeCache.set('message', 85);
  rerender(true);
  unmount();
  vi.advanceTimersToNextFrame();
  expect(currentHeight()).toBe('');
});
