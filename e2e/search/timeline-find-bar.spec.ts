import { expect, test } from '@playwright/test';

test.describe('desktop Find', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test.beforeEach(async ({ page }) => {
    await page.goto('/e2e/fixtures/timeline-find-bar.html?state=matches');
  });

  test('shows the full query and short counter @webkit', async ({ page }) => {
    const bar = page.getByRole('search', { name: 'Find in conversation' });
    const input = bar.getByRole('searchbox');
    const counter = bar.getByText('1 of 2', { exact: true });
    await expect(input).toHaveValue('Lighthouse');
    await input.focus();
    await expect(counter).toBeVisible();

    const field = await input.evaluate((el) => ({
      width: el.parentElement!.getBoundingClientRect().width,
      overflow: el.scrollWidth - el.clientWidth,
    }));
    expect(field.width).toBeGreaterThanOrEqual(150);
    expect(field.overflow).toBeLessThanOrEqual(1);
    expect(await counter.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  });

  test('fits a long counter and the controls inside a 400px pane @webkit', async ({ page }) => {
    await page.addStyleTag({ content: '#root { position: relative; inline-size: 400px; }' });
    const bar = page.getByRole('search', { name: 'Find in conversation' });
    const counter = bar.getByText('1 of 2', { exact: true });
    await counter.evaluate((el) => {
      el.textContent = `1 of ${'9'.repeat(80)}`;
    });

    const layout = await bar.evaluate((el) => ({
      width: el.getBoundingClientRect().width,
      inset: parseFloat(getComputedStyle(el).insetInlineEnd),
      overflow: el.scrollWidth - el.clientWidth,
    }));
    expect(layout.width + 2 * layout.inset).toBeLessThanOrEqual(401);
    expect(layout.overflow).toBeLessThanOrEqual(1);
    const fieldWidth = await bar
      .getByRole('searchbox')
      .evaluate((el) => el.parentElement!.getBoundingClientRect().width);
    expect(fieldWidth).toBeGreaterThanOrEqual(88);
    expect(fieldWidth).toBeLessThan(168);
  });
});

test.describe('phone Find', () => {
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
});
