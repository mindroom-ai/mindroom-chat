// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useVerticalScrollFade } from './useVerticalScrollFade';

it('marks the overflowing edges on mount, scroll and filtering', () => {
  const list = document.createElement('div');
  Object.defineProperties(list, {
    clientHeight: { value: 100 },
    scrollHeight: { value: 250, configurable: true },
  });
  const edges = () =>
    ['data-more-start', 'data-more-end'].filter((attr) => list.hasAttribute(attr));
  const { rerender } = renderHook(({ count }) => useVerticalScrollFade({ current: list }, count), {
    initialProps: { count: 8 },
  });
  expect(edges()).toEqual(['data-more-end']);
  const scrollTo = (top: number) => {
    list.scrollTop = top;
    list.dispatchEvent(new Event('scroll'));
  };
  scrollTo(80);
  expect(edges()).toEqual(['data-more-start', 'data-more-end']);
  scrollTo(149.5);
  expect(edges()).toEqual(['data-more-start']);
  Object.defineProperty(list, 'scrollHeight', { value: 100 });
  rerender({ count: 1 });
  expect(edges()).toEqual([]);
});
