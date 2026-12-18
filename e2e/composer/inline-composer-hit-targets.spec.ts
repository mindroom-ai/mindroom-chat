import { expect, test, type Page } from '@playwright/test';

const frame = (page: Page) => page.locator('div:has(> [data-editor-layout])');
const control = (page: Page, name: string) =>
  frame(page).getByRole('button', { name, exact: true });
const formats = (page: Page) => frame(page).getByRole('toolbar').locator('button[aria-pressed]');
const model = (page: Page) => frame(page).getByRole('button', { name: /^Choose model/ });

async function chooseMaxEffort(page: Page) {
  await model(page).click();
  const picker = page.getByRole('dialog', { name: 'Choose model for the next thread' });
  await picker.getByRole('option', { name: /^Sketch/ }).click();
  await picker.getByRole('radio', { name: 'Max', exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(model(page).locator('[data-effort-glyph] rect[data-filled="true"]')).toHaveCount(6);
}

async function openComposer(page: Page, zoom: string, width: number) {
  await page.goto('/e2e/fixtures/glass-surfaces.html?composer');
  // Page Zoom changes rem sizes without also scaling fixed-pixel controls.
  await page.evaluate((size) => {
    document.documentElement.style.fontSize = size;
  }, zoom);
  await frame(page).evaluate((editor, size) => {
    editor.style.width = `${size}px`;
  }, width);
  await chooseMaxEffort(page);
}

async function expectWrapping(page: Page) {
  await expect(formats(page)).toHaveCount(11);
  const rows = await formats(page).evaluateAll((nodes) => {
    const counts = new Map<number, number>();
    nodes.forEach((node) => {
      const y = node.getBoundingClientRect().top;
      counts.set(y, (counts.get(y) ?? 0) + 1);
    });
    return [...counts.values()];
  });
  expect(rows.length).toBeGreaterThan(1);
  expect(Math.min(...rows.slice(0, -1))).toBeGreaterThan(1);
}

async function expectReachable(page: Page) {
  await frame(page).scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      frame(page).evaluate((host) => {
        const box = host.getBoundingClientRect();
        return [...host.querySelectorAll('button')].flatMap((button) => {
          const { left, right, top, bottom } = button.getBoundingClientRect();
          const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
          return left >= box.left &&
            right <= box.right &&
            top >= box.top &&
            bottom <= box.bottom &&
            button.contains(hit)
            ? []
            : [button.getAttribute('aria-label')];
        });
      })
    )
    .toEqual([]);
}

test('the 288px editor wraps formats at 150% without shelving the max effort control', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1300, height: 900 });
  await openComposer(page, '150%', 288);
  await control(page, 'Formatting').click();
  await expectWrapping(page);
  await expectReachable(page);
  await chooseMaxEffort(page);
  await control(page, 'Hide formatting').click();
  await chooseMaxEffort(page);
});

test.describe('coarse pointer', () => {
  test.use({ hasTouch: true, viewport: { width: 1300, height: 1100 } });

  for (const zoom of ['50%', '150%']) {
    test(`128px touch editor keeps its wrapped controls reachable at ${zoom}`, async ({ page }) => {
      await openComposer(page, zoom, 128);
      await expectReachable(page);
      await control(page, 'Formatting').tap();
      await expectWrapping(page);
      await expectReachable(page);
      await control(page, 'Dictate').tap();
      await expect(page.getByRole('status')).toHaveText('Dictate');
      await control(page, 'Send message').tap();
      await expect(page.getByRole('status')).toHaveText('Send');
      await control(page, 'Hide formatting').tap();
      await expectReachable(page);
    });
  }

  for (const [width, direction] of [
    [72, 'rtl'],
    [84, 'ltr'],
  ] as const) {
    test(`touch Bold marks only the settled selection at ${width}px (${direction})`, async ({
      page,
    }) => {
      await openComposer(page, '150%', width);
      await page.evaluate((dir) => {
        document.documentElement.dir = dir;
      }, direction);
      const text = frame(page).locator('[contenteditable="true"]');
      await text.fill('format me');
      await text.locator('[data-slate-string]').evaluate((leaf) => {
        const node = leaf.firstChild;
        if (node?.textContent !== 'format me') throw new Error('missing draft text');
        window.getSelection()?.setBaseAndExtent(node, 7, node, 9);
      });
      const expectSelection = () =>
        expect
          .poll(() =>
            frame(page).evaluate((host) => ({
              dom: window.getSelection()?.toString(),
              slate: host
                .querySelector('[data-slate-selection]')
                ?.getAttribute('data-slate-selection'),
            }))
          )
          .toEqual({ dom: 'me', slate: 'me' });
      await expectSelection();
      await control(page, 'Formatting').tap();
      await expectWrapping(page);
      await expectReachable(page);
      await expect(text).toBeFocused();
      await expectSelection();
      await control(page, 'Bold').tap();
      await expect.poll(() => text.locator('strong').allTextContents()).toEqual(['me']);
      await expect(text).toBeFocused();
      await expect(control(page, 'Bold')).toHaveAttribute('aria-pressed', 'true');
      await control(page, 'Hide formatting').tap();
      await expect(text).toBeFocused();
    });
  }

  test('a short 336px pane scrolls the formats without hiding Send', async ({ page }) => {
    await openComposer(page, '150%', 336);
    await page.setViewportSize({ width: 1300, height: 280 });
    await control(page, 'Formatting').tap();
    await expectWrapping(page);
    const toolbar = frame(page).getByRole('toolbar');
    expect(await toolbar.evaluate((node) => node.scrollHeight)).toBeGreaterThan(
      await toolbar.evaluate((node) => node.clientHeight)
    );
    await control(page, 'Send message').tap();
    await expect(page.getByRole('status')).toHaveText('Send');
    await control(page, 'Hide formatting').tap();
    await expect(toolbar).toHaveCount(0);
  });

  test('the Dictate and Send touch layers own separate halves of the gap at 150% zoom', async ({
    page,
  }) => {
    await openComposer(page, '150%', 360);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const left = (await control(page, 'Dictate').boundingBox())!;
    const right = (await control(page, 'Send message').boundingBox())!;
    const gap = right.x - (left.x + left.width);
    expect(gap).toBeGreaterThan(0);
    const y = left.y + left.height / 2;
    await page.touchscreen.tap(left.x + left.width + gap * 0.25, y);
    await expect(page.getByRole('status')).toHaveText('Dictate');
    await page.touchscreen.tap(right.x - gap * 0.25, y);
    await expect(page.getByRole('status')).toHaveText('Send');
  });
});
