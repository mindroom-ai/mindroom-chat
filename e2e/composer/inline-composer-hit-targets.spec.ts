import { expect, test, type Page } from '@playwright/test';

const frame = (page: Page) => page.locator('div:has(> [data-editor-layout])');

async function openZoomedComposer(page: Page, zoom = '150%', width?: number) {
  await page.goto('/e2e/fixtures/glass-surfaces.html?composer');
  // The Page Zoom setting changes rem sizes without also scaling fixed-pixel controls.
  await page.evaluate((size) => {
    document.documentElement.style.fontSize = size;
  }, zoom);
  if (width !== undefined) {
    await frame(page).evaluate((editor, size) => {
      editor.style.width = `${size}px`;
    }, width);
  }
  const model = page.getByRole('button', { name: /^Choose model/ });
  await model.click();
  const picker = page.getByRole('dialog', { name: 'Choose model for the next thread' });
  await picker.getByRole('option', { name: /^Sketch/ }).click();
  await picker.getByRole('radio', { name: 'Max', exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(model.locator('[data-effort-glyph] rect[data-filled="true"]')).toHaveCount(6);
}

test('at 150% zoom a 288px editor fits one row beside the widest effort chip', async ({ page }) => {
  await page.setViewportSize({ width: 1300, height: 900 });
  await openZoomedComposer(page, '150%', 288);
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  const before = await send.boundingBox();
  const formatting = page.getByRole('button', { name: 'Formatting', exact: true });
  await formatting.click();

  const overflow = page.getByRole('button', { name: 'More formatting', exact: true });
  const collapse = page.getByRole('button', { name: 'Hide formatting', exact: true });
  const dictate = page.getByRole('button', { name: 'Dictate', exact: true });
  await expect(collapse).toBeVisible();
  const model = await page.getByRole('button', { name: /^Choose model/ }).boundingBox();
  expect(model!.y + model!.height / 2).toBeCloseTo(before!.y + before!.height / 2);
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

  for (const zoom of ['50%', '150%']) {
    test(`a 128px editor keeps all tools reachable without moving Send at ${zoom}`, async ({
      page,
    }) => {
      await openZoomedComposer(page, zoom, 128);
      const editor = frame(page);
      const button = (name: string) => editor.getByRole('button', { name, exact: true });
      const send = button('Send message');
      const before = await editor.boundingBox();
      const sendAt = await send.boundingBox();
      const model = await editor.getByRole('button', { name: /^Choose model/ }).boundingBox();
      expect(model!.y + model!.height).toBeLessThan(sendAt!.y);
      const checkTargets = async () => {
        await expect
          .poll(() =>
            editor.evaluate((host) => {
              const frameBox = host.getBoundingClientRect();
              return [...host.querySelectorAll('button')].flatMap((control) => {
                const { left, right, top, bottom } = control.getBoundingClientRect();
                const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
                const inside =
                  left >= frameBox.left &&
                  right <= frameBox.right &&
                  top >= frameBox.top &&
                  bottom <= frameBox.bottom;
                return inside && control.contains(hit) ? [] : [control.getAttribute('aria-label')];
              });
            })
          )
          .toEqual([]);
        expect(await editor.boundingBox()).toEqual(before);
        expect(await send.boundingBox()).toEqual(sendAt);
      };
      await checkTargets();
      await button('Formatting').tap();
      await expect(button('Hide formatting')).toBeVisible();
      await checkTargets();
      await button('More formatting').tap();
      await expect(page.getByRole('menu', { name: 'More formatting' })).toBeVisible();
      await page.keyboard.press('Escape');
      await button('Hide formatting').tap();
      await checkTargets();
      await button('Dictate').tap();
      await expect(page.getByRole('status')).toHaveText('Dictate');
      await send.tap();
      await expect(page.getByRole('status')).toHaveText('Send');
    });
  }

  for (const [width, direction] of [
    [72, 'rtl'],
    [84, 'ltr'],
  ] as const) {
    test(`Aa opens every format directly at ${width}px (${direction}) without moving Send`, async ({
      page,
    }) => {
      await openZoomedComposer(page, '150%', width);
      await page.evaluate((dir) => {
        document.documentElement.dir = dir;
      }, direction);
      const editor = frame(page);
      const send = editor.getByRole('button', { name: 'Send message' });
      const formatting = editor.getByRole('button', { name: 'Formatting', exact: true });
      const selection = editor.locator('[contenteditable="true"]');
      await page.mouse.move(0, 0);
      expect(
        await editor.getByRole('button').evaluateAll((nodes) =>
          nodes.flatMap((node) => {
            const { left, right, top, bottom } = node.getBoundingClientRect();
            const host = node.closest('div:has(> [data-editor-layout])')!.getBoundingClientRect();
            const css = getComputedStyle(node);
            const painted =
              css.backgroundColor !== 'rgba(0, 0, 0, 0)' ||
              css.backdropFilter !== 'none' ||
              css.boxShadow !== 'none' ||
              getComputedStyle(node, '::before').display !== 'none';
            return left < host.left ||
              right > host.right ||
              !node.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) ||
              (painted && node.getAttribute('aria-label') !== 'Send message')
              ? [node.getAttribute('aria-label')]
              : [];
          })
        )
      ).toEqual([]);
      await selection.fill('format me');
      await selection.press('Shift+ArrowLeft');
      await selection.press('Shift+ArrowLeft');
      const sendAt = await send.boundingBox();
      const frameAt = await editor.boundingBox();
      await formatting.tap();
      const menu = page.getByRole('menu', { name: 'Formatting', exact: true });
      await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(11);
      await expect(menu.getByRole('separator')).toBeVisible();
      expect(await send.boundingBox()).toEqual(sendAt);
      expect(await editor.boundingBox()).toEqual(frameAt);
      await menu.getByRole('menuitemcheckbox', { name: 'Bold', exact: true }).tap();
      await expect(selection.locator('strong')).toHaveText('me');
      await expect(selection).toBeFocused();
      await expect(menu).toBeHidden();
      await formatting.tap();
      await page.keyboard.press('Escape');
      await expect(formatting).toBeFocused();
    });
  }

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
