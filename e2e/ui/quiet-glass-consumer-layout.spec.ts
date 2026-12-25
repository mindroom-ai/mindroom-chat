import { expect, test, type Locator } from '@playwright/test';
import { SCHEMES, seedSettings } from '../helpers/designChoices';
import {
  bounds,
  expectNoCompetingHits,
  expectPageZoom,
  measureHitAreas,
} from '../helpers/hitAreas';
import { PAGE_ZOOM_MIN } from '../../src/app/preferences/settings';

const path = '/e2e/fixtures/quiet-glass-kit.html';
const face = (target: Locator) => target.locator(':scope > span');
const expectTouchSize = async (target: Locator) => {
  const { width, height } = await bounds(target);
  expect.soft(width, 'button hit width').toBeGreaterThanOrEqual(44);
  expect.soft(height, 'button hit height').toBeGreaterThanOrEqual(44);
};
const expectEdge = async (target: Locator, item: Locator, coarse: boolean, end = false) => {
  const [root, child, inset] = await Promise.all([
    bounds(target),
    bounds(item),
    (coarse ? face(target) : target).evaluate((element, endEdge) => {
      const style = getComputedStyle(element);
      return endEdge
        ? parseFloat(style.paddingInlineEnd) + parseFloat(style.borderInlineEndWidth)
        : parseFloat(style.paddingInlineStart) + parseFloat(style.borderInlineStartWidth);
    }, end),
  ]);
  expect
    .soft(
      end ? root.right - child.right : child.left - root.left,
      `${end ? 'end' : 'start'} inset for ${item}`
    )
    .toBeCloseTo(inset, 0);
};
for (const theme of SCHEMES) {
  for (const [width, coarse, zoom] of [
    [1280, false, 100],
    [1280, true, 100],
    [390, false, 100],
    [390, true, 75],
  ] as const) {
    const desktop = width === 1280;
    test.describe(`${theme} ${desktop ? 'desktop' : 'narrow'} ${coarse ? 'coarse' : 'fine'}`, () => {
      test.use({
        viewport: { width, height: 900 },
        hasTouch: coarse,
        colorScheme: theme,
        locale: 'en-US',
        reducedMotion: 'reduce',
      });

      test('keeps consumer button faces aligned and compact', async ({ page }) => {
        await seedSettings(page, { pageZoom: zoom });
        await page.goto(`${path}?consumerLayout&theme=${theme}`);
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(coarse);
        if (zoom !== 100) await expectPageZoom(page, zoom);
        for (const name of ['View', 'Control']) {
          const choice = page.getByRole('radio', { name });
          const icon = choice.locator('svg');
          await expectEdge(choice, icon, coarse);
          expect.soft(await icon.evaluate((node) => getComputedStyle(node).flexShrink)).toBe('0');
        }
        const picker = page.getByRole('button', { name: /^Fern/ });
        const arrow = picker.locator('svg');
        await expectEdge(picker, picker.getByText('Fern', { exact: true }), coarse);
        await expectEdge(picker, arrow, coarse, true);
        expect.soft(await arrow.evaluate((node) => getComputedStyle(node).flexShrink)).toBe('0');
        if (coarse) await expectTouchSize(picker);

        const idle = page.getByRole('region', { name: 'Idle Quick Capture' });
        const ready = page.getByRole('region', { name: 'Ready Quick Capture' });
        const field = idle.getByRole('textbox');
        const send = idle.getByRole('button', { name: 'Send', exact: true });
        const firstLine = await field.evaluate((node) => {
          const css = getComputedStyle(node);
          return (
            node.getBoundingClientRect().top +
            parseFloat(css.borderTopWidth) +
            parseFloat(css.paddingTop) +
            parseFloat(css.lineHeight) / 2
          );
        });
        const { top, height } = await bounds(send);
        expect
          .soft(firstLine, 'first text line shares the tool center')
          .toBeCloseTo(top + height / 2, 0);
        if (coarse) await expectTouchSize(field);
        for (const [button, size] of [
          [page.getByRole('button', { name: 'Cancel upload' }), 36],
          [idle.getByRole('button', { name: 'Send', exact: true }), 32],
          [ready.getByRole('button', { name: 'Send', exact: true }), 32],
          [idle.getByRole('button', { name: 'Screenshot of the front window' }), 32],
          [idle.getByRole('button', { name: 'Screenshot of the whole screen' }), 32],
        ] as const) {
          const painted = coarse ? face(button) : button;
          expect
            .soft(await painted.evaluate((node) => getComputedStyle(node).paddingInline))
            .toBe('0px');
          if (coarse) {
            const { width: paintWidth, height } = await bounds(painted);
            expect.soft(paintWidth, `${button} face width`).toBeCloseTo((size * zoom) / 100, 0);
            expect.soft(paintWidth, `${button} square face`).toBeCloseTo(height, 0);
            await expectTouchSize(button);
          }
        }

        const linked = page.getByRole('button', { name: 'Linked threads (1)', exact: true });
        const linkPaint = coarse ? face(linked) : linked;
        const [linkPadding, linkGap] = await linkPaint.evaluate((node) => {
          const style = getComputedStyle(node);
          return [parseFloat(style.paddingInlineStart), parseFloat(style.columnGap)] as const;
        });
        expect(linkPadding).toBeCloseTo((4 * zoom) / 100, 0);
        expect(linkGap).toBeCloseTo((3 * zoom) / 100, 0);
        if (coarse) await expectTouchSize(linked);
        await linked.click();
        const links = page.getByRole('dialog', { name: 'Linked threads', exact: true });
        const title = links.getByRole('button', { name: /^Map/ });
        await expectEdge(title, title.getByText('Map', { exact: true }), coarse);
        if (coarse) await expectTouchSize(title);

        await page.goto(`${path}?settingsActions=appearance&theme=${theme}`);
        const tile = page.locator('[data-setting-id="pageZoom"]');
        const appearance = tile.getByRole('button', { name: `${zoom}%` });
        const box = await bounds(appearance);
        if (desktop) expect.soft(box.width, 'wide Appearance picker').toBeGreaterThanOrEqual(160);
        else expect.soft(box.width, 'compact Appearance picker').toBeLessThan(100);
        if (coarse) await expectTouchSize(appearance);
      });
    });
  }
}

for (const [width, hasTouch, zoom] of [
  [900, false, 100],
  [375, true, PAGE_ZOOM_MIN],
  [320, true, 150],
] as const) {
  test.describe(`Power levels at ${width}px and ${zoom}%`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch, locale: 'en-US' });

    test('keeps the Power draft fields and actions matched and reachable @webkit', async ({
      page,
    }) => {
      await seedSettings(page, { pageZoom: zoom });
      await page.goto(`${path}?consumerLayout&powerDraft${width === 320 ? '&dir=rtl' : ''}`);
      if (zoom !== 100) await expectPageZoom(page, zoom);
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      const name = page.getByRole('textbox', { name: 'Name', exact: true });
      const power = page.getByRole('spinbutton', { name: 'Power', exact: true });
      const save = page.getByRole('button', { name: 'Save', exact: true });
      const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
      const [field, number, savePaint, cancelPaint] = await Promise.all([
        bounds(name.locator('..')),
        bounds(power.locator('..')),
        bounds(hasTouch ? face(save) : save),
        bounds(hasTouch ? face(cancel) : cancel),
      ]);
      const want = hasTouch ? Math.max(44, (32 * zoom) / 100) : 32;
      for (const { height } of [field, number, savePaint, cancelPaint])
        expect(height).toBeCloseTo(want, 0);
      expect(savePaint.top).toBeCloseTo(cancelPaint.top, 0);
      expect(field.top).toBeCloseTo(number.top, 0);
      if (width > 320) expect(field.top).toBeCloseTo(savePaint.top, 0);
      expect((await bounds(name)).width).toBeGreaterThan(44);
      if (hasTouch) {
        const targets = name.or(power).or(save).or(cancel);
        expect(await measureHitAreas(page, targets)).toEqual({ checked: 4, misses: [] });
        await expectNoCompetingHits(targets);
      }
      await name.fill('Trail steward');
      await cancel.click();
      await expect(name).toHaveCount(0);
    });
  });
}

for (const width of [800, 390, 320]) {
  const narrow = width <= 390;
  test.describe(`Room addresses at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: narrow, locale: 'en-US' });

    test('shows the full server suffix while leaving space to edit the address @webkit', async ({
      page,
    }) => {
      await page.goto(`${path}?roomAddresses${width === 320 ? '&dir=rtl' : ''}`);
      await page.getByRole('button', { name: 'Expand', exact: true }).click();
      const field = page.getByRole('textbox', { name: 'Local Addresses' });
      const row = field.locator('..');
      const save = page.getByRole('button', { name: 'Save', exact: true });
      const server = ':workspace-archive.matrix.example.test:8448';
      const suffix = page.getByText(server, { exact: true }).filter({ visible: true });
      await expect(suffix).toBeVisible();
      await expect(suffix).toHaveAttribute('dir', 'ltr');
      await expect(suffix).toHaveJSProperty('tagName', 'BDI');
      expect((await page.locator('form').ariaSnapshot()).split(server)).toHaveLength(2);
      expect(await suffix.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(
        await suffix.evaluate((node) => node.clientWidth)
      );

      await field.fill('project-notes');
      await field.press('End');
      await expect(field).toHaveValue('project-notes');
      await expect(field).toHaveJSProperty('scrollLeft', 0);
      await expect(save).toBeEnabled();
      const [input, chrome, action, hint] = await Promise.all([
        bounds(field),
        bounds(row),
        bounds(narrow ? face(save) : save),
        bounds(suffix),
      ]);
      expect(input.width).toBeGreaterThanOrEqual(144);
      expect(chrome.top + chrome.height / 2).toBeCloseTo(action.top + action.height / 2, 0);
      if (narrow) expect(hint.top).toBeGreaterThanOrEqual(chrome.bottom);
      else await expect(row.locator('bdi')).toBeVisible();
    });
  });
}
