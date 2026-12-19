import { expect, it, vi } from 'vitest';
import { withCssRules } from '../../test/utils/cssRules';

vi.unmock('./styles.css');

it('uses the Quiet Glass control corner for both message and banner buttons', async () => {
  await withCssRules(async (rules) => {
    const { corner } = await import('../ui/styles/corners');
    const { MessageOptionsButton, MessageToolbarButton } = await import('./styles.css');
    for (const button of [MessageOptionsButton, MessageToolbarButton]) {
      const classes = new Set(button.split(' '));
      const rule = rules.find(({ selector, rule }) => classes.has(selector) && rule?.selectors);
      expect(rule?.rule).toMatchObject({
        selectors: { '&&': { borderRadius: corner.control } },
      });
    }
  });
});
