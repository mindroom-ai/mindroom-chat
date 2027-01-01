import { expect, test, type Locator, type Page } from '@playwright/test';
import { fingersOn } from '../helpers/fingers';

async function transform(image: Locator) {
  return image.evaluate((element) => {
    const matrix = new DOMMatrix(getComputedStyle(element).transform);
    return { scale: matrix.a, x: matrix.e, y: matrix.f };
  });
}

const more = (page: Page) => page.getByRole('button', { name: 'More actions', exact: true });
const zoomFit = (page: Page) => page.getByRole('menuitem', { name: /^Fit image/ });
const fitPill = (page: Page) => page.getByRole('button', { name: 'Fit image', exact: true });
const close = (page: Page) => page.getByRole('button', { name: 'Close', exact: true });

/** One finger from `fromX` to `toX` at mid-height, in moves of 16 px as a finger makes them. */
const swipe = async (page: Page, fromX: number, toX: number) => {
  const session = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', x?: number) =>
    session.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: x === undefined ? [] : [{ id: 1, x, y: 420 }],
    });
  await send('touchStart', fromX);
  for (let x = fromX + 16; x <= toX; x += 16) await send('touchMove', x);
  await send('touchEnd');
  await session.detach();
};

test.describe('quiet image viewer on phones', { tag: '@webkit' }, () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('puts long filenames and navigation in More and shows only the position dots below the image', async ({
    page,
  }) => {
    const caption =
      'Panoramic view of alpine lakes surrounded by snow-capped granite peaks and pine forests at sunrise';
    await page.goto(
      `/e2e/fixtures/image-viewer.html?phone&theme=dark&alt=${encodeURIComponent(caption)}`
    );
    const image = page.getByRole('img', { name: caption });
    await expect(image).toBeVisible();
    await expect(page.getByText(caption, { exact: true })).toHaveCount(1);
    await expect(page.getByRole('status')).toHaveCSS('clip-path', 'inset(50%)');
    await expect(page.getByRole('button', { name: 'Next image' })).toBeHidden();
    const dots = page.locator('[data-gallery-dots]');
    await expect(dots).toBeVisible();
    expect((await dots.boundingBox())!.y).toBeGreaterThanOrEqual(
      (await image.boundingBox())!.y + (await image.boundingBox())!.height
    );
    await expect(dots.locator('[data-current]')).toHaveCount(1);
    for (const action of [
      close(page),
      more(page),
      page.getByRole('button', { name: 'Download' }),
    ]) {
      const box = (await action.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await more(page).tap();
    const menu = page.getByRole('menu');
    await expect(menu.getByText(caption, { exact: true })).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Next image' }).tap();
    await expect(menu).toBeHidden();
    await expect(page.getByRole('status')).toHaveText(`3 / 3 · ${caption}`);
  });

  test('uses a compact count for long sets and no position for singles', async ({ page }) => {
    await page.goto('/e2e/fixtures/image-viewer.html?phone&long');
    await expect(page.getByRole('status')).toHaveText('2 / 40 · Test image');
    await expect(page.locator('[data-gallery-dots]')).toHaveCount(0);
    await page.goto('/e2e/fixtures/image-viewer.html?phone&single');
    await expect(close(page)).toBeVisible();
    await expect(page.getByRole('status')).toHaveCount(0);
    await more(page).tap();
    await expect(page.getByRole('menuitem', { name: 'Next image' })).toHaveCount(0);
  });

  test('one Fit image tap resets zoom and closes More', async ({ page }) => {
    await page.goto('/e2e/fixtures/image-viewer.html?phone');
    const image = page.getByRole('img', { name: 'Test image' });
    await more(page).tap();
    const menu = page.getByRole('menu');
    await menu.getByRole('menuitem', { name: 'Zoom In' }).tap();
    await expect(menu).toBeVisible();
    await expect.poll(async () => (await transform(image)).scale).toBeCloseTo(1.2);

    await fitPill(page).tap();
    await expect.poll(() => transform(image)).toEqual({ scale: 1, x: 0, y: 0 });
    await expect(menu).toBeHidden();
  });
});

test.describe('image viewer touch gestures', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('pinch, pan, then double-tap to fit and swipe to the previous image', async ({ page }) => {
    await page.goto('/e2e/fixtures/image-viewer.html?phone');
    const image = page.getByRole('img', { name: 'Test image' });
    await expect(image).toBeVisible();
    const touch = await fingersOn(page);

    await touch('touchStart', [[1, 150, 400]]);
    await touch('touchStart', [
      [1, 150, 400],
      [2, 250, 400],
    ]);
    await touch('touchMove', [
      [1, 100, 400],
      [2, 300, 400],
    ]);
    await expect.poll(async () => (await transform(image)).scale).toBeCloseTo(2);
    // CDP touchEnd lists the fingers being lifted, not the remaining touches.
    await touch('touchEnd', [[2, 300, 400]]);
    const before = await transform(image);
    await touch('touchMove', [[1, 150, 440]]);
    await expect.poll(async () => (await transform(image)).x).toBeCloseTo(before.x + 50);
    await expect.poll(async () => (await transform(image)).y).toBeCloseTo(before.y + 40);
    await expect(image).toHaveCSS('transition-duration', '0s');
    await touch('touchEnd', []);

    await touch('touchStart', [[3, 200, 450]]);
    await touch('touchMove', [[3, 170, 420]]);
    await touch('touchEnd', []);
    await expect.poll(async () => (await transform(image)).x).toBeCloseTo(before.x + 20);
    await expect.poll(async () => (await transform(image)).y).toBeCloseTo(before.y + 10);
    expect(await page.evaluate(() => window.visualViewport?.scale)).toBe(1);

    await page.touchscreen.tap(195, 420);
    await page.touchscreen.tap(195, 420);
    await expect.poll(() => transform(image)).toEqual({ scale: 1, x: 0, y: 0 });
    await expect(close(page)).toBeVisible();
    await swipe(page, 120, 320);
    await expect(page.locator('#viewer-state')).toHaveText('open 0');
  });

  test('the Fit image pill resets a small pinch so a swipe can page again', async ({ page }) => {
    await page.goto('/e2e/fixtures/image-viewer.html?phone');
    const image = page.getByRole('img', { name: 'Test image' });
    await expect(image).toBeVisible();
    const fit = fitPill(page);
    await expect(fit).toHaveCount(0);
    const touch = await fingersOn(page);
    await touch('touchStart', [
      [1, 150, 400],
      [2, 250, 400],
    ]);
    await touch('touchMove', [
      [1, 140, 400],
      [2, 260, 400],
    ]);
    await touch('touchEnd', []);
    await expect.poll(async () => (await transform(image)).scale).toBeCloseTo(1.2);

    await close(page).focus();
    await page.keyboard.press('Tab');
    await expect(fit).toBeFocused();
    await fit.tap();
    await expect.poll(() => transform(image)).toEqual({ scale: 1, x: 0, y: 0 });
    await expect(fit).toHaveCount(0);
    await expect(more(page)).toBeFocused();
    await swipe(page, 120, 320);
    await expect(page.locator('#viewer-state')).toHaveText('open 0');
  });
});

test.describe('phone dismiss gesture', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('double-tap zooms without hiding chrome; a down drag only dismisses at fit', async ({
    page,
  }) => {
    await page.goto('/e2e/fixtures/image-viewer.html?phone');
    const image = page.getByRole('img', { name: 'Test image' });
    await image.tap();
    await image.tap();
    await expect.poll(async () => (await transform(image)).scale).toBe(2);
    await expect(close(page)).toBeVisible();

    const session = await page.context().newCDPSession(page);
    const dragDown = async () => {
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: 195, y: 415 }],
      });
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: 195, y: 545 }],
      });
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    await dragDown();
    await expect(page.locator('#viewer-state')).toHaveText('open 1');
    await expect(close(page)).toBeVisible();
    // Chromium can suppress a tap immediately after a synthetic fling.
    await more(page).click();
    await zoomFit(page).click();
    await expect.poll(async () => (await transform(image)).scale).toBe(1);
    await page.keyboard.press('Escape');
    await dragDown();
    await expect(page.locator('#viewer-state')).toHaveText('closed 1');
  });
});

test.describe('image viewer left-edge close on phones', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  const state = (page: Page) => page.locator('#viewer-state');

  test('a swipe from the left edge closes it, and does not also step back', async ({ page }) => {
    await page.goto('/e2e/fixtures/image-viewer.html?phone');
    await expect(page.getByRole('img', { name: 'Test image' })).toBeVisible();
    await swipe(page, 4, 200);
    await expect(state(page)).toHaveText('closed 1');
    await expect(page.locator('[data-image-viewer]')).toHaveCount(0);
  });

  test('a swipe away from the edge still steps, and zoomed in an edge drag pans', async ({
    page,
  }) => {
    await page.goto('/e2e/fixtures/image-viewer.html?phone');
    await expect(page.getByRole('img', { name: 'Test image' })).toBeVisible();
    await swipe(page, 120, 320);
    await expect(state(page)).toHaveText('open 0');

    const image = page.getByRole('img', { name: 'Test image' });
    await image.dblclick();
    await expect.poll(async () => (await transform(image)).scale).toBe(2);
    await swipe(page, 4, 200);
    await expect(state(page)).toHaveText('open 0');
    await expect(page.locator('[data-image-viewer]')).toHaveCount(1);
  });
});

test('mouse dragging follows the cursor at double zoom and releases outside the image', async ({
  page,
}) => {
  await page.goto('/e2e/fixtures/image-viewer.html');
  const image = page.getByRole('img', { name: 'Test image' });
  await image.dblclick();
  await expect.poll(async () => (await transform(image)).scale).toBe(2);
  await page.mouse.move(400, 350);
  await page.mouse.down();
  await page.mouse.move(440, 380);
  await expect.poll(async () => (await transform(image)).x).toBe(40);
  await expect.poll(async () => (await transform(image)).y).toBe(30);
  await expect(image).toHaveCSS('transition-duration', '0s');
  await page.mouse.move(440, 5);
  await page.mouse.up();
  const released = await transform(image);
  await page.mouse.move(500, 300);
  await expect.poll(() => transform(image)).toEqual(released);
});

test('ctrl with the wheel zooms toward the cursor', async ({ page }) => {
  await page.goto('/e2e/fixtures/image-viewer.html');
  const image = page.getByRole('img', { name: 'Test image' });
  await expect(image).toBeVisible();
  // Measured once laid out at its decoded size, which a cold dev server can lag behind.
  await image.evaluate((element: HTMLImageElement) => element.decode());
  const start = (await image.boundingBox())!;
  const cursor = { x: start.x + start.width * 0.25, y: start.y + start.height * 0.75 };
  // Where the cursor sits on the picture, as a share of its width and height.
  const spot = async () => {
    const box = (await image.boundingBox())!;
    return [(cursor.x - box.x) / box.width, (cursor.y - box.y) / box.height];
  };
  await page.mouse.move(cursor.x, cursor.y);
  await page.keyboard.down('ControlOrMeta');
  await page.mouse.wheel(0, -100);
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('ControlOrMeta');

  await expect.poll(async () => (await transform(image)).scale).toBeCloseTo(1.4);
  await expect.poll(async () => (await spot())[0]).toBeCloseTo(0.25, 2);
  await expect.poll(async () => (await spot())[1]).toBeCloseTo(0.75, 2);
});

test('tabbing from More to the picture closes the menu without moving focus', async ({ page }) => {
  await page.goto('/e2e/fixtures/image-viewer.html');
  await more(page).click();
  await page.keyboard.press('End');
  await expect(zoomFit(page)).toBeFocused();

  const controls = page.getByRole('button', { name: 'Image controls' });
  await page.keyboard.press('Tab');
  await expect(controls).toBeFocused();
  await expect(page.getByRole('menu')).toBeHidden();
  await page.keyboard.press('Space');
  await expect(close(page)).toBeHidden();
  await expect(controls).toBeFocused();
});

test('transparent art has a light theme backing on the picture itself', async ({ page }) => {
  await page.goto('/e2e/fixtures/image-viewer.html?theme=light&transparent');
  const image = page.getByRole('img', { name: 'Test image' });
  await image.evaluate((element: HTMLImageElement) => element.decode());
  // Light palette's SurfaceVariant.Container.
  await expect(image).toHaveCSS('background-color', 'rgb(244, 244, 248)');
});

test('the desktop viewer is unframed and its chrome never moves the picture', async ({ page }) => {
  await page.goto('/e2e/fixtures/image-viewer.html?theme=dark');
  const dialog = page.getByRole('dialog', { name: 'Test image' });
  const image = dialog.getByRole('img');
  const count = dialog.locator('[data-gallery-position]');
  await expect(count).toHaveText('2 / 3');
  await image.evaluate((element: HTMLImageElement) => element.decode());
  const bounds = (await image.boundingBox())!;
  const next = (await dialog.getByRole('button', { name: 'Next image' }).boundingBox())!;
  expect(next.x).toBeGreaterThanOrEqual(bounds.x + bounds.width);
  expect((await count.boundingBox())!.y).toBeGreaterThanOrEqual(bounds.y + bounds.height);
  await expect(dialog).toHaveCSS('border-top-width', '0px');

  await image.click();
  await expect(close(page)).toBeHidden();
  await expect(count).toBeHidden();
  expect(await image.boundingBox()).toEqual(bounds);
  await image.dblclick();
  await expect.poll(async () => (await transform(image)).scale).toBe(2);
  await expect(close(page)).toBeHidden();
  await expect(fitPill(page)).toBeHidden();
  await image.click();
  await expect(close(page)).toBeVisible();
  await expect(fitPill(page)).toBeVisible();
  await more(page).click();
  const zoomIn = dialog.getByRole('menuitem', { name: 'Zoom In' });
  await expect(zoomIn).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(more(page)).toBeFocused();
  await expect(zoomIn).toBeHidden();
  await expect(dialog).toBeVisible();

  await more(page).click();
  await expect(zoomIn).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(more(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(zoomIn).toBeHidden();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

for (const dir of ['ltr', 'rtl']) {
  test(`keeps the viewer chrome and stage below the windowed macOS titlebar in ${dir}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 800, height: 500 });
    await page.goto('/e2e/fixtures/image-viewer.html');
    await page.locator('html').evaluate((root, direction) => {
      root.setAttribute('data-shell', 'desktop');
      root.setAttribute('data-custom-titlebar', '');
      root.setAttribute('dir', direction);
    }, dir);

    const image = page.getByRole('img', { name: 'Test image' });
    await image.evaluate((element: HTMLImageElement) => element.decode());
    const imageBounds = (await image.boundingBox())!;
    for (const action of [
      close(page),
      more(page),
      page.getByRole('button', { name: 'Download' }),
    ]) {
      const box = (await action.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(36);
      expect(imageBounds.y).toBeGreaterThanOrEqual(box.y + box.height);
    }

    // The picture is centred in the inset stage, not the full-screen gesture surface.
    const centre = {
      x: imageBounds.x + imageBounds.width / 2,
      y: imageBounds.y + imageBounds.height / 2,
    };
    await page.mouse.dblclick(centre.x, centre.y);
    await expect.poll(async () => (await transform(image)).scale).toBe(2);
    const zoomed = (await image.boundingBox())!;
    expect(Math.abs(zoomed.y + zoomed.height / 2 - centre.y)).toBeLessThan(1);

    await more(page).click();
    const menu = (await page.getByRole('menu').boundingBox())!;
    const trigger = (await more(page).boundingBox())!;
    expect(menu.y).toBeGreaterThanOrEqual(trigger.y + trigger.height);
  });
}
