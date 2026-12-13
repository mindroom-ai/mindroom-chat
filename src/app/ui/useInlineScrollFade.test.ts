// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { markInlineOverflow } from './useInlineScrollFade';

const row = (scrollLeft: number, direction = 'ltr') => {
  const element = document.createElement('div');
  element.style.direction = direction;
  document.body.append(element);
  Object.defineProperties(element, {
    scrollLeft: { value: scrollLeft },
    scrollWidth: { value: 500 },
    clientWidth: { value: 300 },
  });
  return element;
};
const marks = (element: HTMLElement) => ({
  start: element.hasAttribute('data-more-start'),
  end: element.hasAttribute('data-more-end'),
});

afterEach(() => document.body.replaceChildren());

describe('markInlineOverflow', () => {
  it('marks the edges a sideways row has more beyond, in reading order', () => {
    const cases: Array<[number, { start: boolean; end: boolean }]> = [
      [0, { start: false, end: true }],
      [100, { start: true, end: true }],
      [200, { start: true, end: false }],
      // Right to left: 0 at the start, negative toward the end.
      [-100, { start: true, end: true }],
      [-200, { start: true, end: false }],
      // A pixel short of either edge counts as there.
      [1, { start: false, end: true }],
      [-199, { start: true, end: false }],
    ];
    for (const [scrollLeft, expected] of cases) {
      const element = row(scrollLeft, scrollLeft < 0 ? 'rtl' : 'ltr');
      markInlineOverflow(element);
      expect(marks(element), `scrollLeft ${scrollLeft}`).toEqual(expected);
    }
  });

  it.each([
    ['ltr', -30, 230],
    ['rtl', 30, -230],
  ] as const)(
    'clamps elastic overscroll to the correct edge (%s)',
    (direction, beforeStart, pastEnd) => {
      const start = row(beforeStart, direction);
      markInlineOverflow(start);
      expect(marks(start)).toEqual({ start: false, end: true });
      const end = row(pastEnd, direction);
      markInlineOverflow(end);
      expect(marks(end)).toEqual({ start: true, end: false });
    }
  );

  it('marks nothing on a row that fits', () => {
    const element = document.createElement('div');
    Object.defineProperties(element, {
      scrollWidth: { value: 300 },
      clientWidth: { value: 300 },
    });
    markInlineOverflow(element);
    expect(marks(element)).toEqual({ start: false, end: false });
  });
});
