import { expect, test } from '@playwright/test';

test('code block headers show the language icon and icon-only actions', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/e2e/fixtures/code-blocks.html?theme=dark');
  const block = page.locator('pre').first();

  await expect(block.getByRole('img', { name: 'bash' })).toBeVisible();
  await expect(block.locator('[data-code-icon="bash"]')).toHaveCSS('color', 'rgb(94, 204, 113)');
  const wrap = block.getByRole('button', { name: 'Wrap lines', exact: true });
  await expect(wrap).toHaveAttribute('aria-pressed', 'true');

  await block.getByRole('button', { name: 'Copy code', exact: true }).click();
  await expect(block.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
    'brew untap jackielii/tap'
  );
});

test.describe('coarse pointer', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('code block header fits native hits with a smaller wrap face', async ({ page }) => {
    await page.goto('/e2e/fixtures/code-blocks.html');
    const block = page.locator('pre').first();
    const toolbar = block.locator('[data-code-block-actions]');
    const wrap = toolbar.getByRole('button', { name: 'Wrap lines', exact: true });
    await expect(toolbar.locator('..')).toHaveCSS('padding-block', '0px');
    await expect(block.locator('[data-code-icon="bash"]')).toHaveCSS('width', '20px');
    await expect(wrap).toHaveCSS('height', '44px');
    await expect(wrap).toHaveCSS('width', '44px');
    expect(await wrap.evaluate((button) => getComputedStyle(button, '::before').width)).toBe(
      '28px'
    );
    await wrap.tap({ position: { x: 4, y: 4 } });
    await expect(wrap).toHaveAttribute('aria-pressed', 'false');
  });
});

test('fenced code stays syntax highlighted while it streams', async ({ page }) => {
  await page.goto('/e2e/fixtures/code-blocks.html');
  const streaming = page.getByRole('region', { name: 'Streaming code' });
  const code = streaming.locator('pre code');
  await expect(code.locator('.token.keyword')).toHaveCount(1);
  expect(
    await page.evaluate(() => (window as Window & { Prism?: { manual?: boolean } }).Prism?.manual)
  ).toBe(true);

  // Mutation callbacks run before the browser can paint, so any uncolored
  // code they observe would have been visible for a frame.
  await streaming.evaluate((section) => {
    const state = { uncolored: 0 };
    Object.assign(window, { streamingCode: state });
    new MutationObserver(() => {
      const element = section.querySelector('pre code');
      if (element && !element.querySelector('.token')) state.uncolored += 1;
    }).observe(section, { childList: true, subtree: true, characterData: true });
  });
  await streaming.getByRole('button', { name: 'Stream another line' }).click();
  await expect(code).toContainText('const line1 = 1;');
  await streaming.getByRole('button', { name: 'Stream another line' }).click();

  await expect(code).toContainText('const line2 = 2;');
  await expect(code.locator('.token.keyword')).toHaveCount(3);
  expect(
    await page.evaluate(
      () => (window as unknown as { streamingCode: { uncolored: number } }).streamingCode.uncolored
    )
  ).toBe(0);
});
