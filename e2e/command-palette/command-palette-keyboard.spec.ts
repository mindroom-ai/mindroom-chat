import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { standInVisualViewport } from '../helpers/keyboardViewport';

// The command palette on a phone while the on-screen keyboard opens and closes. Its search field
// keeps its place in every frame, and the list ends at the keyboard, both when the keyboard
// shortens the page (the iOS app's web view, Chrome on Android) and when it shrinks only the
// visual viewport (Safari, played by a stand-in). Set COMMAND_PALETTE_KEYBOARD_SHOTS=<directory>
// for screenshots.
const PASSWORD = 'command-palette-keyboard-spec-password';
const SHOTS = process.env.COMMAND_PALETTE_KEYBOARD_SHOTS;
const WIDTH = 440;
const FULL = 956;
const WITH_KEYBOARD = 613;
const STATUS_BAR = 62;

test.use({
  viewport: { width: WIDTH, height: FULL },
  hasTouch: true,
  isMobile: true,
});

const palette = (page: Page) => page.getByRole('dialog', { name: 'Command palette', exact: true });

const openPalette = async (page: Page, statusBar = STATUS_BAR, pageZoom = 100) => {
  const user = await registerDisposableUser(`cpk_${Date.now().toString(36)}`, PASSWORD);
  for (let index = 1; index <= 5; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await createRoom(HOMESERVER, user.accessToken, { name: `Garden plot ${index}` });
  }
  await seedSettings(page, { useSystemTheme: false, themeId: 'dark-theme', pageZoom });
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: user.username,
    password: PASSWORD,
  });
  await page.addStyleTag({ content: `:root { --app-inset-top: ${statusBar}px; }` });
  await page.getByRole('button', { name: 'Find anything', exact: true }).tap();
  await expect(palette(page).getByRole('combobox')).toBeFocused();
  await expect(palette(page).getByRole('option').nth(7)).toBeAttached();
  // Every dialog rises a few pixels as it appears; measure from where it comes to rest.
  await page
    .locator('[data-modal-layer]')
    .evaluate((layer) =>
      Promise.all(layer.getAnimations({ subtree: true }).map((animation) => animation.finished))
    );
};

/** Resizes the page and waits until the app has drawn at least one frame at that size. */
const resizeTo = async (page: Page, width: number, height: number) => {
  await page.setViewportSize({ width, height });
  await page.waitForFunction((expected) => window.innerHeight === expected, height);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      })
  );
};

/** The distinct tops the field has, frame by frame, while `move` runs and for 20 frames after. */
const fieldTopsDuring = async (page: Page, move: () => Promise<void>): Promise<number[]> => {
  const recording = await page.evaluateHandle(() => {
    const field = document.querySelector('[data-command-palette-shell] input');
    const state = { tops: [] as number[], left: Infinity };
    const record = () => {
      const top = Math.round(field?.getBoundingClientRect().top ?? NaN);
      if (state.tops.at(-1) !== top) state.tops.push(top);
      state.left -= 1;
      if (state.left > 0) requestAnimationFrame(record);
    };
    record();
    return state;
  });
  await move();
  await recording.evaluate((state) => {
    state.left = 20;
  });
  await expect.poll(() => recording.evaluate((state) => state.left)).toBe(0);
  return recording.evaluate((state) => state.tops);
};

/** The field, the tabs and the end of the list all show above `bottom`. */
const expectAbove = async (page: Page, bottom: number) => {
  const last = palette(page).getByRole('option').last();
  await last.scrollIntoViewIfNeeded();
  for (const part of [
    palette(page).getByRole('combobox'),
    palette(page).getByRole('tablist'),
    last,
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const box = await part.boundingBox();
    expect(box?.y).toBeGreaterThanOrEqual(0);
    expect((box?.y ?? NaN) + (box?.height ?? NaN)).toBeLessThanOrEqual(bottom);
  }
};

const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

test.beforeEach(async () => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  test.setTimeout(120_000);
});

test('the field stays in place when the keyboard shortens the page', async ({ page }) => {
  await openPalette(page);
  await shot(page, 'opened');
  const tops = await fieldTopsDuring(page, async () => {
    await resizeTo(page, WIDTH, WITH_KEYBOARD);
    await shot(page, 'keyboard');
    await resizeTo(page, WIDTH, FULL);
  });
  expect(tops).toHaveLength(1);

  await expectAbove(page, FULL);
  await resizeTo(page, WIDTH, WITH_KEYBOARD);
  await expectAbove(page, WITH_KEYBOARD);
});

test('the field and tabs stay above the keyboard of a small phone on its side', async ({
  page,
}) => {
  // A phone on its side has no status bar.
  await openPalette(page, 0);
  await resizeTo(page, 667, 160);
  const tabs = await palette(page).getByRole('tablist').boundingBox();
  const field = await palette(page).getByRole('combobox').boundingBox();
  expect(field?.y).toBeGreaterThanOrEqual(0);
  expect((tabs?.y ?? NaN) + (tabs?.height ?? NaN)).toBeLessThanOrEqual(160);
});

test('a small phone at 150% page zoom still shows results above the keyboard', async ({ page }) => {
  await openPalette(page, 20, 150);
  await resizeTo(page, 375, 330);
  const field = await palette(page).getByRole('combobox').boundingBox();
  const results = await palette(page).getByRole('tabpanel').boundingBox();
  expect(field?.y).toBeGreaterThan(20);
  expect(results?.height).toBeGreaterThanOrEqual(44);
});

test('the list ends at a keyboard that shrinks only the visual viewport', async ({
  context,
  page,
}) => {
  await standInVisualViewport(context);
  await openPalette(page);
  const tops = await fieldTopsDuring(page, async () => {
    await page.evaluate(
      (height) => window.__setKeyboardViewport?.(height, 0, 'resize'),
      WITH_KEYBOARD
    );
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.style.getPropertyValue('--app-height'))
      )
      .toBe(`${WITH_KEYBOARD}px`);
  });
  expect(tops).toHaveLength(1);
  await expectAbove(page, WITH_KEYBOARD);
});
