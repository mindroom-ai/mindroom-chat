import { describe, expect, it, vi } from 'vitest';
import { withCssRules } from '../../../test/utils/cssRules';

vi.unmock('./RoomOverlay.css');

describe('RoomOverlay scroll classes', () => {
  it('opts out of native scroll anchoring on timeline Scroll while keeping it enabled for Compact View', async () => {
    await withCssRules(async (rules) => {
      const { Scroll, ScrollViewport, footerInset, topInset } = await import('./RoomOverlay.css');
      const { View } = await import('../../threads/overview/CompactRoomView.css');
      const rulesForClasses = (classList: string) =>
        classList
          .split(/\s+/)
          .filter(Boolean)
          .map((name) => rules.find((css) => css.selector === name)?.rule)
          .filter((rule): rule is Record<string, unknown> => rule !== undefined);

      expect(Scroll.split(/\s+/)).toEqual(expect.arrayContaining(ScrollViewport.split(/\s+/)));
      expect(rulesForClasses(Scroll)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            scrollPaddingTop: topInset,
            scrollPaddingBottom: footerInset,
          }),
          expect.objectContaining({ overflowAnchor: 'none' }),
        ])
      );

      expect(View.split(/\s+/)).toEqual(expect.arrayContaining(ScrollViewport.split(/\s+/)));
      expect(rulesForClasses(ScrollViewport).some((r) => 'overflowAnchor' in r)).toBe(false);
      expect(rulesForClasses(View).some((r) => 'overflowAnchor' in r)).toBe(false);
    });
  });
});
