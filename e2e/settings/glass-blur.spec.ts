import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword, openAccountMenu } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { sampleScreenshot } from '../helpers/glassVisual';

const signIn = async (page: Page, gpu: boolean) => {
  // Exercise both branches of app detection regardless of the runner's physical GPU.
  await page.addInitScript((enableRefraction) => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function context(
      this: HTMLCanvasElement,
      type: string,
      ...args: unknown[]
    ) {
      if (type === 'webgl') return enableRefraction ? { getExtension: () => null } : null;
      return getContext.apply(this, [type, ...args] as Parameters<typeof getContext>);
    } as typeof getContext;
  }, gpu);
  const { username, password } = await registerDisposableUser(
    `glass_blur_${Date.now().toString(36)}`,
    'glass-blur-spec-password'
  );
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
};

const openSettings = async (page: Page, menuFilter?: string) => {
  await openAccountMenu(page);
  const item = page.getByRole('menuitem', { name: 'Settings', exact: true });
  if (menuFilter) {
    // The menu's scroll body sits inside the element that paints the glass.
    await expect
      .poll(() =>
        item.evaluate((element) => {
          for (let surface = element.parentElement; surface; surface = surface.parentElement) {
            const filter = getComputedStyle(surface).backdropFilter;
            if (filter !== 'none') return filter;
          }
          return 'none';
        })
      )
      .toBe(menuFilter);
  }
  await item.click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(dialog).toBeVisible();
  return dialog;
};
const sliderOf = (dialog: Locator) => dialog.getByRole('slider', { name: 'Glass blur' });
const resetOf = (dialog: Locator) => dialog.getByRole('button', { name: 'Reset', exact: true });
const layeredBlur = (dialog: Locator) =>
  dialog.evaluate((element) => getComputedStyle(element, '::after').backdropFilter);
const filterAt = (radius: number) => `blur(${radius}px) saturate(1.75)`;

test.beforeEach(async ({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Uses Chromium filter serialization and media emulation');
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
});

test('search focuses Glass blur and edits scale real native glass across reload and reset', async ({
  page,
}) => {
  await signIn(page, false);
  const dialog = await openSettings(page, filterAt(12));
  await expect.poll(() => layeredBlur(dialog)).toBe(filterAt(16));
  const search = dialog.getByRole('combobox', { name: 'Search settings' });
  await search.fill('frosted');
  await expect(dialog.getByRole('option', { name: /Glass blur/ })).toBeVisible();
  await search.press('Enter');

  const slider = sliderOf(dialog);
  const reset = resetOf(dialog);
  await expect(slider).toBeFocused();
  await expect(reset).toBeDisabled();
  const trackWidth = await slider.evaluate((element) => element.getBoundingClientRect().width);
  await slider.press('ArrowRight');
  await expect(slider).toHaveAttribute('aria-valuetext', '105%');
  expect(await slider.evaluate((element) => element.getBoundingClientRect().width)).toBe(
    trackWidth
  );
  await slider.press('Home');
  await expect(slider).toHaveValue('0');
  await expect.poll(() => layeredBlur(dialog)).toBe(filterAt(0));

  const { width, height } = (await slider.boundingBox())!;
  await slider.click({ position: { x: width - 2, y: height / 2 } });
  await expect(slider).toHaveValue('200');
  await expect.poll(() => layeredBlur(dialog)).toBe(filterAt(32));
  await page.reload();
  await openSettings(page, filterAt(24));
  await expect(slider).toHaveValue('200');
  await reset.click();
  await expect(slider).toHaveValue('100');
  await expect(slider).toBeFocused();
  await expect(reset).toBeDisabled();
  await expect.poll(() => layeredBlur(dialog)).toBe(filterAt(16));
});

test('active Liquid Glass repaints at zero blur without a new filter, and honors opaque mode', async ({
  page,
}) => {
  await signIn(page, true);
  const dialog = await openSettings(page);
  const slider = sliderOf(dialog);
  await slider.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect(dialog).toHaveAttribute('data-liquid-glass', 'active');
  const url = await dialog.evaluate((element) =>
    element.style.getPropertyValue('--liquid-glass-filter')
  );
  const blur = page.locator(`${url.match(/#([^"()]+)/)?.[0]} feGaussianBlur`);
  await expect(blur).toHaveAttribute('stdDeviation', '3');
  const original = await blur.elementHandle();

  // Paint the live filter over controlled stripes, away from the dialog's nearly opaque tint.
  await page.evaluate((filterUrl) => {
    const stripes = document.createElement('div');
    stripes.style.cssText = `position:fixed;inset:0 auto auto 0;inline-size:180px;block-size:100px;
      pointer-events:none;z-index:2147483647;
      background:repeating-linear-gradient(90deg, black 0 3px, white 3px 6px)`;
    const lens = document.createElement('div');
    lens.style.cssText = `position:absolute;inset:0;backdrop-filter:${filterUrl}`;
    stripes.append(lens);
    document.body.append(stripes);
  }, url);
  const stripeContrast = async () => {
    const points = Array.from({ length: 18 }, (_, index) => ({ x: 60 + index, y: 70 }));
    const levels = (await sampleScreenshot(page, points)).map(([red]) => red);
    return Math.max(...levels) - Math.min(...levels);
  };
  await expect.poll(stripeContrast).toBeLessThan(55);
  await slider.press('Home');
  await expect(blur).toHaveAttribute('stdDeviation', '0');
  expect(await original.evaluate((node) => node.isConnected)).toBe(true);
  await expect.poll(stripeContrast).toBeGreaterThan(200);
  await slider.press('End');
  await expect(blur).toHaveAttribute('stdDeviation', '6');

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }],
  });
  await expect(dialog).not.toHaveAttribute('data-liquid-glass', 'active');
  await expect(dialog).toHaveCSS('backdrop-filter', 'none');
  await expect
    .poll(() =>
      dialog.evaluate((element) => {
        const context = document.createElement('canvas').getContext('2d')!;
        context.fillStyle = getComputedStyle(element).backgroundColor;
        context.fillRect(0, 0, 1, 1);
        return context.getImageData(0, 0, 1, 1).data[3];
      })
    )
    .toBe(255);
  await expect
    .poll(() => dialog.evaluate((el) => getComputedStyle(el, '::after').display))
    .toBe('none');
  await expect(slider).toHaveValue('200');
});

test.describe('Glass blur on a narrow touch phone', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 320, height: 844 } });

  test('keeps the slider usable at 150% Page Zoom with a longer Reset label', async ({ page }) => {
    await signIn(page, false);
    await page.goto('/settings/appearance');
    await page.locator('[data-setting-id="pageZoom"]').getByRole('button').tap();
    await page.getByRole('menuitemradio', { name: '150%', exact: true }).tap();
    await page.evaluate(() => localStorage.setItem('i18nextLng', 'de'));
    await page.goto('/settings/appearance');
    await expect(page.locator('html')).toHaveCSS('font-size', '24px');

    const row = page.locator('[data-setting-id="glassBlur"]');
    const slider = row.getByRole('slider', { name: 'Glasunschärfe', exact: true });
    await slider.scrollIntoViewIfNeeded();
    const { width, height } = (await slider.boundingBox())!;
    expect(width).toBeGreaterThanOrEqual(64);
    expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

    await slider.tap({ position: { x: 2, y: height / 2 } });
    await expect(slider).toHaveValue('0');
    await slider.tap({ position: { x: width - 2, y: height / 2 } });
    await expect(slider).toHaveValue('200');
    await row.getByRole('button', { name: 'Zurücksetzen', exact: true }).tap();
    await expect(slider).toHaveValue('100');
  });
});
