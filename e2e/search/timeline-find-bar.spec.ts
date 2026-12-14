import { expect, test, type Locator, type Page } from '@playwright/test';

const centerY = ({ y, height }: { y: number; height: number }) => y + height / 2;
const controls = (bar: Locator) =>
  ['Previous match', 'Next match', 'Close find'].map((name) =>
    bar.getByRole('button', { name, exact: true })
  );

async function sizeOf(locator: Locator) {
  await expect(locator).toBeVisible();
  return (await locator.boundingBox())!;
}

async function expectBarInsidePane(page: Page, bar: Locator) {
  const pane = await sizeOf(page.locator('#root'));
  const box = await sizeOf(bar);
  expect(box.x).toBeGreaterThanOrEqual(pane.x - 1);
  expect(box.x + box.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
  expect(await bar.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
}

async function expectControlRow(bar: Locator) {
  const input = await sizeOf(bar.getByRole('searchbox'));
  const actions = controls(bar);
  for (const action of actions) {
    expect(centerY(await sizeOf(action))).toBeCloseTo(centerY(input), 0);
  }
  const divider = await actions[0]!.evaluate((el) => {
    const strip = el.parentElement!;
    const { y, height } = strip.getBoundingClientRect();
    return { y, height, width: parseFloat(getComputedStyle(strip).borderInlineStartWidth) };
  });
  expect(divider.width).toBeGreaterThan(0);
  expect(centerY(divider)).toBeCloseTo(centerY(input), 0);
  return input;
}

async function expectUnclipped(locator: Locator) {
  expect(await locator.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
}

const setPaneWidth = (page: Page, width: number) =>
  page.addStyleTag({ content: `#root { position: relative; inline-size: ${width}px; }` });

test.describe('desktop Find', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('shows the full query and short counter @webkit', async ({ page }) => {
    await page.goto('/e2e/fixtures/timeline-find-bar.html?state=matches');
    const bar = page.getByRole('search', { name: 'Find in conversation' });
    const input = bar.getByRole('searchbox');
    const counter = bar.getByText('1 of 2', { exact: true });
    await expect(input).toHaveValue('Lighthouse');
    await input.focus();
    const editable = await expectControlRow(bar);
    expect(editable.width).toBeGreaterThanOrEqual(80);
    expect(centerY(await sizeOf(counter))).toBeCloseTo(centerY(editable), 0);
    expect(
      await input.evaluate((el) => el.parentElement!.getBoundingClientRect().width)
    ).toBeGreaterThanOrEqual(150);
    await expectUnclipped(input);
    await expectUnclipped(counter);
  });

  for (const [width, zoom] of [
    [480, 150],
    [420, 125],
    [400, 125],
  ] as const) {
    test(`stacks the status in a ${width}px pane at ${zoom}% zoom @webkit`, async ({ page }) => {
      await page.goto(`/e2e/fixtures/timeline-find-bar.html?state=matches&zoom=${zoom}`);
      await setPaneWidth(page, width);
      const bar = page.getByRole('search', { name: 'Find in conversation' });
      const input = bar.getByRole('searchbox');
      const counter = bar.getByText('1 of 2', { exact: true });
      await expect(input).toHaveValue('Lighthouse');
      await input.focus();
      const editable = await expectControlRow(bar);
      expect(editable.width).toBeGreaterThanOrEqual(80);
      await expectUnclipped(input);
      await expectUnclipped(counter);
      expect((await sizeOf(counter)).y).toBeGreaterThanOrEqual(editable.y + editable.height);
      await expectBarInsidePane(page, bar);
    });
  }

  test.describe('localized searching status', () => {
    test.use({ locale: 'fr-FR' });

    for (const width of [480, 400]) {
      test(`keeps the editable input usable in a ${width}px pane @webkit`, async ({ page }) => {
        await page.goto('/e2e/fixtures/timeline-find-bar.html?state=searching');
        await setPaneWidth(page, width);
        const bar = page.getByRole('search');
        const input = bar.getByRole('searchbox');
        const status = bar.getByText('Recherche dans les anciens messages...', { exact: true });
        await expect(status).toBeVisible();
        await input.fill('test');
        expect((await sizeOf(input)).width).toBeGreaterThanOrEqual(80);
        await expectUnclipped(input);
        await expectBarInsidePane(page, bar);
      });
    }
  });
});

test.describe('phone Find', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  for (const zoom of [100, 150]) {
    test(`keeps Find usable with matches at ${zoom}% zoom @webkit`, async ({ page }) => {
      await page.goto(`/e2e/fixtures/timeline-find-bar.html?state=matches&zoom=${zoom}`);
      const bar = page.getByRole('search', { name: 'Find in conversation' });
      const input = bar.getByRole('searchbox');
      const counter = bar.getByText('1 of 2', { exact: true });
      await expect(input).toHaveValue('Lighthouse');
      const editable = await expectControlRow(bar);
      const status = await sizeOf(counter);
      expect(editable.width).toBeGreaterThanOrEqual(80);
      if (zoom === 100) {
        expect(centerY(status)).toBeCloseTo(centerY(editable), 0);
        await expectUnclipped(input);
      } else {
        // At higher zoom, native input scrolling is fine when the query text does not fit.
        expect(status.y).toBeGreaterThanOrEqual(editable.y + editable.height);
      }
      await expectUnclipped(counter);
      await expectBarInsidePane(page, bar);
    });
  }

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
        const message = bar.getByText(status, { exact: true });
        await expect(message).toBeInViewport({ ratio: 1 });
        await expectUnclipped(message);
        await expect(field).toBeInViewport({ ratio: 1 });
        const fieldBox = await expectControlRow(bar);
        expect((await sizeOf(message)).y).toBeGreaterThanOrEqual(fieldBox.y + fieldBox.height);
        await expectBarInsidePane(page, bar);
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
