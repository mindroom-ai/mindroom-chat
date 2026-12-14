import { expect, test } from '@playwright/test';

test.use({ hasTouch: true, isMobile: true });

for (const width of [320, 390]) {
  for (const [state, status] of [
    ['empty', 'No matches'],
    ['searching', 'Searching older...'],
    ['loading', 'No matches'],
  ] as const) {
    test(`keeps ${width}px Find usable at 150% zoom (${state}) @webkit`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`/e2e/fixtures/timeline-find-bar.html?state=${state}`);
      const bar = page.getByRole('search', { name: 'Find in conversation' });
      const field = bar.getByRole('searchbox');
      const actions = ['Previous match', 'Next match', 'Close find'].map((name) =>
        bar.getByRole('button', { name, exact: true })
      );
      const message = bar.getByText(status, { exact: true });
      await expect(message).toBeInViewport({ ratio: 1 });
      expect(await message.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      await expect(field).toBeInViewport({ ratio: 1 });
      expect(await bar.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      const fieldBox = (await field.boundingBox())!;
      for (const action of actions) {
        await expect(action).toBeInViewport({ ratio: 1 });
        const box = (await action.boundingBox())!;
        expect(box.y + box.height / 2).toBeCloseTo(fieldBox.y + fieldBox.height / 2, 0);
      }
      if (state === 'loading') {
        const loading = bar.getByRole('button', { name: 'Loading...' });
        await expect(loading).toBeInViewport({ ratio: 1 });
        expect((await loading.boundingBox())!.y).toBeGreaterThan(fieldBox.y + fieldBox.height);
      }
      await bar.getByRole('button', { name: 'Close find' }).click();
      await expect(bar).toHaveCount(0);
    });
  }
}
