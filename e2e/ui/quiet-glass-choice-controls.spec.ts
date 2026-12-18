import { expect, test, type Locator } from '@playwright/test';
import {
  PAGE_ZOOM_DEFAULT,
  PAGE_ZOOM_MAX,
  PAGE_ZOOM_MIN,
} from '../../src/app/preferences/settings';
import { contrastRatio, sampleScreenshot } from '../helpers/glassVisual';
import { pressTab } from '../helpers/keyboard';

const path = '/e2e/fixtures/quiet-glass-kit.html';
const trackSelector = ':scope > span[data-checked]';

test('keyboard choice controls toggle without submitting until consent is checked @webkit', async ({
  page,
}) => {
  await page.goto(`${path}?choiceSample`);
  const consent = page.getByRole('checkbox', { name: 'Share the trail map' });
  const notifications = page.getByRole('switch', { name: 'Trail notifications' });
  const save = page.getByRole('button', { name: 'Save choices' });
  const saved = page.getByRole('status');

  await save.click();
  await expect(consent).toBeFocused();
  await expect(saved).toHaveCount(0);
  await consent.press('Space');
  await expect(consent).toBeChecked();
  await pressTab(page);
  await expect(notifications).toBeFocused();
  await page.keyboard.press('Space');
  await expect(notifications).toBeChecked();
  await page.keyboard.press('Enter');
  await expect(notifications).not.toBeChecked();
  await expect(saved).toHaveCount(0);
  await expect(page.getByRole('switch', { name: 'Managed notifications' })).toBeDisabled();
  await pressTab(page);
  await expect(save).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(saved).toHaveText('Choices saved');
});

test.describe('phone choices', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, deviceScaleFactor: 2 });

  test('paints legible native checkbox states @webkit', async ({ page, browserName }) => {
    await page.goto(`${path}?choiceSample&theme=dark`);
    const checkbox = page.getByRole('checkbox', { name: 'Share the trail map' });
    await expect(checkbox).not.toBeChecked();
    await checkbox.evaluate((input) => {
      // Recreate the dialog paint and put the sample at a fractional origin.
      Object.assign(input.closest('form')!.style, {
        backgroundColor: '#313134',
        padding: '8.25px',
      });
    });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await checkbox.scrollIntoViewIfNeeded();
    const { x, y, middle } = await checkbox.evaluate((input) => {
      const box = input.getBoundingClientRect();
      return {
        x: box.left + window.scrollX + box.width / 2,
        y: box.top + window.scrollY,
        middle: box.height / 2,
      };
    });
    // At 2x, the straight edge has a fully covered row even when two CSS rows straddle it.
    const edges = await sampleScreenshot(
      page,
      [-2, -1, 0, 1, 2].flatMap((dx) =>
        [-2, -0.5, 0, 0.5, 1].map((dy) => ({ x: x + dx, y: y + dy }))
      ),
      'device'
    );
    const ratios = Array.from({ length: 5 }, (_, line) => {
      const [surface, ...stroke] = edges.slice(line * 5, line * 5 + 5);
      return Math.max(...stroke.map((pixel) => contrastRatio(pixel, surface!)));
    }).sort((a, b) => a - b);
    expect(ratios[2], 'unchecked edge against the adjacent surface').toBeGreaterThanOrEqual(3);

    const expectMark = async (mixed: boolean) => {
      const patch = Array.from({ length: 15 * 15 }, (_, index) => ({
        x: x + (index % 15) - 7,
        y: y + middle + Math.floor(index / 15) - 7,
      }));
      const pixels = await sampleScreenshot(page, patch, 'device');
      // The fill is the dominant paint well inside the border, not the unchecked background.
      const counts = new Map<string, number>();
      for (const pixel of pixels) counts.set(pixel.join(), (counts.get(pixel.join()) ?? 0) + 1);
      const fill = pixels.reduce((a, b) =>
        counts.get(a.join())! >= counts.get(b.join())! ? a : b
      );
      const mark = patch.filter((_, index) => contrastRatio(pixels[index]!, fill) >= 3);
      expect(mark.length, `${mixed ? 'dash' : 'check'} pixels at 3:1 against fill`).toBeGreaterThan(
        pixels.length / 12
      );
      const rows = mark.map((point) => point.y);
      expect(Math.max(...rows) - Math.min(...rows) < 5, 'only the mixed mark is flat').toBe(mixed);
    };
    await checkbox.press('Space');
    await expect(checkbox).toBeChecked();
    await expectMark(false);
    await checkbox.evaluate((input: HTMLInputElement) => {
      input.indeterminate = true;
    });
    await expect(checkbox).toHaveJSProperty('checked', true);
    await expectMark(true);
    await checkbox.press('Space');
    await expect(checkbox).toHaveJSProperty('indeterminate', false);
    await expect(checkbox).not.toBeChecked();

    if (browserName === 'chromium') {
      await page.emulateMedia({ forcedColors: 'active' });
      await expect(checkbox).toHaveCSS('appearance', 'auto');
      await checkbox.press('Space');
      await expect(checkbox).toBeChecked();
    }
  });
});

for (const [control, legacy] of [
  ['Quiet Glass', false],
  ['legacy Folds', true],
] as const) {
  test(`keeps the ${control} switch thumb inside the RTL track in both states @webkit`, async ({
    page,
  }) => {
    await page.goto(`${path}?choiceSample&dir=rtl${legacy ? '&legacySwitch' : ''}`);
    const notifications = page.getByRole('switch', { name: 'Trail notifications' });
    await expect(notifications).toHaveCSS('direction', 'rtl');
    if (!legacy) {
      await expect(notifications).toHaveCSS('width', '44px');
      await expect(notifications).toHaveCSS('height', '24px');
    }
    for (const checked of [false, true]) {
      if (checked) await notifications.click();
      await expect(notifications).toHaveAttribute('aria-checked', String(checked));
      await expect
        .poll(() =>
          notifications.evaluate(
            (button, selector) => {
              const track = selector ? button.querySelector(selector)! : button;
              const target = button.getBoundingClientRect();
              const box = track.getBoundingClientRect();
              const thumb = track.firstElementChild!.getBoundingClientRect();
              const start = box.right - thumb.right;
              const end = thumb.left - box.left;
              return {
                inside: Math.min(start, end) >= 0,
                atEnd: end < start,
                trackInsideTarget: box.left >= target.left && box.right <= target.right,
              };
            },
            legacy ? null : trackSelector
          )
        )
        .toEqual({ inside: true, atEnd: checked, trackInsideTarget: true });
    }
  });
}

const switchBounds = (control: Locator) =>
  control.evaluate((button, selector) => {
    const rect = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    };
    return { target: rect(button), track: rect(button.querySelector(selector)!) };
  }, trackSelector);

test.describe('stacked shortcut switches on touch', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    locale: 'en-US',
    reducedMotion: 'reduce',
  });

  for (const zoom of [PAGE_ZOOM_MIN, 75, PAGE_ZOOM_DEFAULT, PAGE_ZOOM_MAX]) {
    test(`keeps real 44px targets and independent taps at ${zoom}% @webkit`, async ({ page }) => {
      await page.goto(`${path}?shortcutZoom=${zoom}`);
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      await expect
        .poll(() => page.locator('html').evaluate((root) => root.style.fontSize))
        .toBe(zoom === PAGE_ZOOM_DEFAULT ? '' : `${zoom}%`);
      const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true });
      const upper = dialog.getByRole('switch', { name: /^Show shortcut hints while holding / });
      const lower = dialog.getByRole('switch', { name: / records voice messages$/ });
      await expect(upper).toBeChecked();
      await expect(lower).toBeChecked();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await lower.scrollIntoViewIfNeeded();
      await expect(upper).toBeInViewport({ ratio: 0.99 });
      await expect(lower).toBeInViewport({ ratio: 0.99 });
      const [first, second] = await Promise.all([switchBounds(upper), switchBounds(lower)]);
      expect(first.target.y + first.target.height).toBeLessThanOrEqual(second.target.y);
      for (const { target, track } of [first, second]) {
        expect(target.width).toBeGreaterThanOrEqual(Math.max(44, track.width));
        expect(target.height).toBeGreaterThanOrEqual(Math.max(44, track.height));
        expect(track.width).toBeCloseTo((44 * zoom) / 100);
        expect(track.height).toBeCloseTo((24 * zoom) / 100);
      }

      // The facing edges sit outside the painted tracks but inside the buttons.
      const upperTapY = first.target.y + first.target.height - 2;
      const lowerTapY = second.target.y + 2;
      expect(upperTapY).toBeGreaterThan(first.track.y + first.track.height);
      expect(lowerTapY).toBeLessThan(second.track.y);
      await page.touchscreen.tap(first.target.x + first.target.width / 2, upperTapY);
      await expect(upper).not.toBeChecked();
      await expect(lower).toBeChecked();
      await page.touchscreen.tap(second.target.x + second.target.width / 2, lowerTapY);
      await expect(lower).not.toBeChecked();
      await expect(upper).not.toBeChecked();
    });
  }
});
