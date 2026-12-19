import { expect, test, type Locator, type TestInfo } from '@playwright/test';
import { SCHEMES, seedSettings } from '../helpers/designChoices';
import { bounds, expectPageZoom } from '../helpers/hitAreas';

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
    .soft(end ? root.right - child.right : child.left - root.left, `${end ? 'end' : 'start'} inset for ${item}`)
    .toBeCloseTo(inset, 0);
};
const shot = async (info: TestInfo, name: string, sample: Locator) => {
  if (process.env.QUIET_GLASS_CONSUMER_PROOF)
    await sample.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' });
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
      test.use({ viewport: { width, height: 900 }, hasTouch: coarse, colorScheme: theme, locale: 'en-US', reducedMotion: 'reduce' });

      test('keeps consumer button faces aligned and compact', async ({ page }, info) => {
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
        for (const [button, size] of [
          [page.getByRole('button', { name: 'Cancel upload' }), 36],
          [idle.getByRole('button', { name: 'Send', exact: true }), 32],
          [ready.getByRole('button', { name: 'Send', exact: true }), 32],
          [idle.getByRole('button', { name: 'Screenshot of the front window' }), 32],
          [idle.getByRole('button', { name: 'Screenshot of the whole screen' }), 32],
        ] as const) {
          const painted = coarse ? face(button) : button;
          expect.soft(await painted.evaluate((node) => getComputedStyle(node).paddingInline)).toBe('0px');
          if (coarse) {
            const { width: paintWidth, height } = await bounds(painted);
            expect.soft(paintWidth, `${button} face width`).toBeCloseTo((size * zoom) / 100, 0);
            expect.soft(paintWidth, `${button} square face`).toBeCloseTo(height, 0);
            await expectTouchSize(button);
          }
        }
        await shot(info, 'access-and-icons', page.getByRole('main'));

        await page.getByRole('button', { name: 'Linked threads (1)', exact: true }).click();
        const links = page.getByRole('dialog', { name: 'Linked threads', exact: true });
        const title = links.getByRole('button', { name: /^Map/ });
        await expectEdge(title, title.getByText('Map', { exact: true }), coarse);
        if (coarse) await expectTouchSize(title);
        await shot(info, 'linked-threads', links);

        await page.goto(`${path}?settingsActions=appearance&theme=${theme}`);
        const tile = page.locator('[data-setting-id="pageZoom"]');
        const appearance = tile.getByRole('button', { name: `${zoom}%` });
        const box = await bounds(appearance);
        if (desktop) expect.soft(box.width, 'wide Appearance picker').toBeGreaterThanOrEqual(160);
        else expect.soft(box.width, 'compact Appearance picker').toBeLessThan(100);
        if (coarse) await expectTouchSize(appearance);
        await shot(info, 'appearance', tile);
      });
    });
  }
}
