import { expect, test } from '@playwright/test';

const viewport = { width: 360, height: 640 };
test.use({ viewport, reducedMotion: 'reduce' });

for (const place of ['drawer', 'sheet'] as const) {
  for (const direction of ['ltr', 'rtl'] as const) {
    test(`keeps long dictation notices and their controls inside the phone ${place} (${direction})`, async ({
      page,
    }) => {
      await page.goto(`/e2e/fixtures/dictation-error-notice.html?${place}&${direction}`);

      const panel =
        place === 'drawer'
          ? page.locator('#phone-nav-drawer')
          : page.getByRole('region', { name: 'Phone panel' });
      if (place === 'drawer') {
        await expect(panel.getByRole('navigation')).toBeVisible();
        await expect(panel.locator('[data-nav-slot]:empty')).toHaveCount(1);
      }

      const card = panel.getByRole('alert');
      const jump = card.getByRole('button', { name: /Open An example discussion/ });
      const dismiss = card.getByRole('button', { name: 'Dismiss notice', exact: true });
      await expect(card).toBeVisible();
      const bounds = (await panel.boundingBox())!;
      if (place === 'drawer') expect(bounds.width).toBeLessThanOrEqual(viewport.width - 56);
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
      expect(bounds.y).toBeGreaterThanOrEqual(0);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
      for (const element of [card, jump, dismiss]) {
        await expect(element).toBeVisible();
        const box = (await element.boundingBox())!;
        expect(box.x).toBeGreaterThan(bounds.x);
        expect(box.x + box.width).toBeLessThan(bounds.x + bounds.width);
        expect(box.y).toBeGreaterThan(bounds.y);
        expect(box.y + box.height).toBeLessThan(bounds.y + bounds.height);
      }
      const destination = jump.getByText(/^Open An example discussion/);
      await expect(destination).toHaveCSS('text-overflow', 'ellipsis');
      expect(await destination.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      await dismiss.click();
      await expect(card).toHaveCount(0);
    });
  }
}
