import { expect, test } from '@playwright/test';

test.describe('desktop Find', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('shows the full query and short counter @webkit', async ({ page }) => {
    await page.goto('/e2e/fixtures/timeline-find-bar.html?state=matches');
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

  test.describe('localized searching status', () => {
    test.use({ locale: 'fr-FR' });

    for (const width of [480, 400]) {
      test(`keeps the editable input usable in a ${width}px pane @webkit`, async ({ page }) => {
        await page.goto('/e2e/fixtures/timeline-find-bar.html?state=searching');
        await page.addStyleTag({
          content: `#root { position: relative; inline-size: ${width}px; }`,
        });
        const bar = page.getByRole('search');
        const input = bar.getByRole('searchbox');
        const status = bar.getByText('Recherche dans les anciens messages...', { exact: true });
        await expect(status).toBeVisible();
        await input.fill('test');

        const layout = await bar.evaluate((el) => ({
          width: el.getBoundingClientRect().width,
          inset: parseFloat(getComputedStyle(el).insetInlineEnd),
          overflow: el.scrollWidth - el.clientWidth,
        }));
        expect(layout.width + 2 * layout.inset).toBeLessThanOrEqual(width + 1);
        expect(layout.overflow).toBeLessThanOrEqual(1);

        const editable = await input.evaluate((el) => ({
          width: el.clientWidth,
          overflow: el.scrollWidth - el.clientWidth,
        }));
        expect(editable.width).toBeGreaterThanOrEqual(80);
        expect(editable.overflow).toBeLessThanOrEqual(1);
      });
    }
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
        await page.goto(`/e2e/fixtures/timeline-find-bar.html?state=${state}&zoom=150`);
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
