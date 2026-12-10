import { expect, test } from '@playwright/test';

for (const [slot, direction] of [
  ['drawer', 'ltr'],
  ['sheet', 'rtl'],
] as const) {
  test(`keeps long dictation notices and their controls inside the phone ${slot} (${direction})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto(`/e2e/fixtures/dictation-error-notice.html?${slot}&${direction}`);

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
    await dismiss.click({ timeout: 5_000 });
    await expect(card).toHaveCount(0);
  });
}
