import { expect, test, type Locator } from '@playwright/test';
import { PAGE_ZOOM_DEFAULT, PAGE_ZOOM_MIN } from '../../src/app/preferences/settings';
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

  for (const zoom of [PAGE_ZOOM_MIN, 75, PAGE_ZOOM_DEFAULT]) {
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
        expect(target.width).toBeGreaterThanOrEqual(44);
        expect(target.height).toBeGreaterThanOrEqual(44);
        expect(track.width).toBeCloseTo((44 * zoom) / 100);
        expect(track.height).toBeCloseTo((24 * zoom) / 100);
      }

      // The facing edges sit outside the painted tracks but inside the buttons.
      await page.touchscreen.tap(
        first.target.x + first.target.width / 2,
        first.target.y + first.target.height - 2
      );
      await expect(upper).not.toBeChecked();
      await expect(lower).toBeChecked();
      await page.touchscreen.tap(second.target.x + second.target.width / 2, second.target.y + 2);
      await expect(lower).not.toBeChecked();
      await expect(upper).not.toBeChecked();
    });
  }
});
