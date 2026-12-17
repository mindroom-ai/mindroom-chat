import { expect, test, type Page } from '@playwright/test';

async function openZoomedComposer(page: Page) {
  await page.goto('/e2e/fixtures/glass-surfaces.html?composer');
  // The Page Zoom setting changes rem sizes without also scaling fixed-pixel controls.
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '150%';
  });
  const model = page.getByRole('button', { name: /^Choose model/ });
  await model.click();
  const picker = page.getByRole('dialog', { name: 'Choose model for the next thread' });
  await picker.getByRole('option', { name: /^Sketch/ }).click();
  await picker.getByRole('radio', { name: 'Max', exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(model.locator('[data-effort-glyph] rect[data-filled="true"]')).toHaveCount(6);
}

test('at 150% zoom a 360px composer fits formatting beside the widest effort chip', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1300, height: 900 });
  await openZoomedComposer(page);
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  const before = await send.boundingBox();
  const formatting = page.getByRole('button', { name: 'Formatting', exact: true });
  await formatting.click();

  const overflow = page.getByRole('button', { name: 'More formatting', exact: true });
  const collapse = page.getByRole('button', { name: 'Hide formatting', exact: true });
  const dictate = page.getByRole('button', { name: 'Dictate', exact: true });
  await expect(collapse).toBeVisible();
  expect(await collapse.evaluate((node) => node.getBoundingClientRect().right)).toBeLessThanOrEqual(
    await dictate.evaluate((node) => node.getBoundingClientRect().left)
  );
  expect(await send.boundingBox()).toEqual(before);
  await overflow.click();
  await expect(page.getByRole('menu', { name: 'More formatting' })).toBeVisible();
  await page.keyboard.press('Escape');
  await dictate.click();
  await expect(page.getByRole('status')).toHaveText('Dictate');
  await collapse.click();
  await expect(formatting).toBeVisible();
});

test.describe('coarse pointer', () => {
  test.use({ hasTouch: true, viewport: { width: 1300, height: 900 } });

  test('the Dictate and Send touch layers own separate halves of the gap at 150% zoom', async ({
    page,
  }) => {
    await openZoomedComposer(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const dictate = page.getByRole('button', { name: 'Dictate', exact: true });
    const send = page.getByRole('button', { name: 'Send message', exact: true });
    const left = (await dictate.boundingBox())!;
    const right = (await send.boundingBox())!;
    const gap = right.x - (left.x + left.width);
    expect(gap).toBeGreaterThan(0);
    const y = left.y + left.height / 2;
    const nearDictate = left.x + left.width + gap * 0.25;
    const nearSend = right.x - gap * 0.25;

    await page.touchscreen.tap(nearDictate, y);
    await expect(page.getByRole('status')).toHaveText('Dictate');
    await page.touchscreen.tap(nearSend, y);
    await expect(page.getByRole('status')).toHaveText('Send');
  });
});
