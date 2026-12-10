import { expect, test } from '@playwright/test';

for (const slot of ['drawer', 'sheet&rtl']) {
  test(`keeps long dictation notices and their controls inside the phone ${slot}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto(`/e2e/fixtures/dictation-error-notice.html?${slot}`);

    const panel = page.getByRole('region', { name: 'Phone panel' });
    const card = panel.getByRole('alert');
    const jump = card.getByRole('button', { name: /Open An example discussion/ });
    const dismiss = card.getByRole('button', { name: 'Dismiss' });
    const bounds = (await panel.boundingBox())!;
    for (const element of [card, jump, dismiss]) {
      await expect(element).toBeVisible();
      const box = (await element.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(bounds.x);
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    }
    await expect(
      jump
        .getByText(/^Open An example discussion/)
        .evaluate((el) => el.scrollWidth > el.clientWidth)
    ).resolves.toBe(true);
    await dismiss.click();
    await expect(card).toHaveCount(0);
  });
}
