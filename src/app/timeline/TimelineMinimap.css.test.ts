import { describe, expect, it, vi } from 'vitest';
import { withCssRules } from '../../test/utils/cssRules';

vi.unmock('../ui/styles/RoomOverlay.css');

describe('the timeline minimap styles', () => {
  it('anchor the minimap bottom above the composer rather than the transient dock', async () => {
    await withCssRules(async (rules) => {
      const { MinimapContainer } = await import('./TimelineMinimap.css');
      const { controlsTopInset, footerInset } = await import('../ui/styles/RoomOverlay.css');
      const containerRule = rules.find((css) => css.selector === MinimapContainer)?.rule;

      expect(containerRule).toBeDefined();
      expect(containerRule?.top).toBe(controlsTopInset);
      expect(containerRule?.bottom).toBe(`var(--room-composer-height, ${footerInset})`);
      expect(containerRule?.bottom).not.toBe(footerInset);
    });
  });
});

describe('the thread approvals dock styles', () => {
  it('re-enable pointer events on the visible approvals bar inside the dock', async () => {
    await withCssRules(async (rules) => {
      const { Bar } = await import('../approvals/ThreadApprovals.css');
      const barClasses = new Set(Bar.split(' '));
      const barRules = rules.filter((css) => barClasses.has(css.selector));

      expect(barRules.some((css) => css.rule?.pointerEvents === 'auto')).toBe(true);
    });
  });
});
