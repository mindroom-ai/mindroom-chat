import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  expect,
  test,
  type Browser,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { standInVisualViewport } from '../helpers/keyboardViewport';
import { sendRoomMessage } from '../helpers/matrix';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  CHROMIUM_WITH_SCROLLBARS,
} from '../helpers/disposableAccounts';

// On a phone (390 by 844, touch) the composer row at rest is "More actions", "Record voice
// message", the text box and "Send message". "More actions" opens a menu with Attach files,
// Create poll, Formatting, and Emoji. Escape gives focus back to "More actions". Every
// control of the row and of the menu takes at least 44 px to a finger. A desktop (1280 by 800)
// keeps its tools on one row under the text box. Checked in Chromium and, when PLAYWRIGHT_WEBKIT_EXECUTABLE
// names Playwright's WebKit, in WebKit. Set PHONE_COMPOSER_SHOTS=<directory> to save the composer
// in light and dark, closed and with the menu open.
const PASSWORD = 'phone-composer-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.PHONE_COMPOSER_SHOTS;
const TARGET = 44;

const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
const DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
const MESSAGES = [
  'Which checks still block the launch on Thursday?',
  'The load test passed at 2,100 requests per second, well above the target we set last week.',
  'Security review signs off on Thursday once the token rotation lands.',
  'The API page needs one more pass before the docs ship; two examples still use the old field.',
] as const;
const PHONE_ROW = ['More actions', 'Record voice message', 'Send message'];
const DESKTOP_ROW = ['More actions', 'Emoji', 'Formatting', 'Record voice message'];
const MENU = ['Attach files', 'Create poll', 'Formatting', 'Emoji'];

test.use({
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
});

/** 25 other rooms, and one room with a short conversation. */
const seed = async (engine: string) => {
  const reader = await registerDisposableUser(`pcm_reader_${engine}_${RUN}`, PASSWORD);
  await Promise.all(
    Array.from({ length: 25 }, (_, index) =>
      createRoom(HOMESERVER, reader.accessToken, { name: `Project room ${index + 1}` })
    )
  );
  const roomId = await createRoom(HOMESERVER, reader.accessToken, { name: 'Launch planning' });
  for (const body of MESSAGES) {
    // eslint-disable-next-line no-await-in-loop
    await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, { msgtype: 'm.text', body });
  }
  return { reader, roomId };
};

type World = Awaited<ReturnType<typeof seed>>;

const openRoom = async (page: Page, world: World) => {
  await page.evaluate(
    (to) => {
      window.history.pushState(null, '', to);
      window.dispatchEvent(new PopStateEvent('popstate'));
    },
    `/home/${encodeURIComponent(world.roomId)}`
  );
  await expect(page.getByText(MESSAGES[3], { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(textBox(page)).toBeVisible();
};

const button = (scope: Page | Locator, name: string) =>
  scope.getByRole('button', { name, exact: true });

const textBox = (page: Page) => page.locator('[data-editable-name="RoomInput"]');

/** The bottom of the screen, where the composer is, reaching up to `extra` when it is given. */
const shot = async (page: Page, name: string, extra?: Locator) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const viewport = page.viewportSize();
  if (!viewport) return;
  const box = extra ? await extra.boundingBox() : null;
  const top = Math.max(0, Math.min(viewport.height - 240, (box?.y ?? viewport.height) - 12));
  await page.screenshot({
    path: path.join(SHOTS, `${name}.png`),
    clip: { x: 0, y: top, width: viewport.width, height: viewport.height - top },
  });
};

/**
 * The controls beside the text box (or, with `below`, in the row under it), left to right, and
 * the width of the text box's column.
 */
const composerRow = async (page: Page, below = false) =>
  textBox(page).evaluate((editable, under) => {
    // The editor layout holds the text box's scrolling column and the control slots.
    const row = editable.closest('[data-editor-layout]');
    if (!row) return { names: [], textWidth: 0 };
    const column = [...row.children].find((child) => child.contains(editable)) ?? editable;
    const text = editable.getBoundingClientRect();
    // Only the row's own controls: on the text box's line (or under it), not the model picker.
    const buttons = [...row.querySelectorAll<HTMLButtonElement>('button[aria-label]')]
      .map((candidate) => ({ candidate, rect: candidate.getBoundingClientRect() }))
      .filter(({ candidate, rect }) =>
        under
          ? rect.width > 0 && rect.top >= text.bottom - 1 && !candidate.closest('[role="toolbar"]')
          : rect.width > 0 && rect.top < text.bottom && rect.bottom > text.top
      )
      .sort((a, b) => a.rect.left - b.rect.left);
    return {
      names: buttons.map(({ candidate }) => candidate.getAttribute('aria-label') ?? ''),
      textWidth: column.getBoundingClientRect().width,
    };
  }, below);

/** Taps 1 px inside the 44 px square around a control's centre, at its four edges. */
const hitArea = async (target: Locator, alone = false) =>
  target.evaluate(
    (element, { size, alone }) => {
      const rect = element.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const halfHeight = Math.max(size, rect.height) / 2 - 1;
      const halfWidth = (alone ? Math.max(size, rect.width) : rect.width) / 2 - 1;
      const owner = (x: number, y: number) =>
        document.elementFromPoint(x, y)?.closest('button, [role^="menuitem"]') === element;
      return {
        top: owner(cx, cy - halfHeight),
        bottom: owner(cx, cy + halfHeight),
        // Along the row, the reach stops halfway to the next control (4 px gaps).
        start: owner(cx - halfWidth, cy),
        end: owner(cx + halfWidth, cy),
        height: rect.height,
      };
    },
    { size: TARGET, alone }
  );

const expectTall = async (target: Locator, what: string) => {
  const area = await hitArea(target);
  expect
    .soft(area, `${what}: 44 px tall to a finger`)
    .toEqual({ top: true, bottom: true, start: true, end: true, height: area.height });
};

const TRANSPARENT = 'rgba(0, 0, 0, 0)';

const expectFlat = async (target: Locator) => {
  await expect.soft(target).toHaveCSS('background-color', TRANSPARENT, { timeout: 2_000 });
  expect.soft(await target.evaluate((el) => getComputedStyle(el, '::before').display)).toBe('none');
};

const tap = async (page: Page, target: Locator) => {
  const at = await target.boundingBox();
  if (!at) throw new Error('nothing to tap');
  await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
};

const openMenu = async (page: Page) => {
  const more = button(page, 'More actions');
  await tap(page, more);
  const menu = page.getByRole('menu', { name: 'More actions' });
  await expect(menu).toBeVisible();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  return menu;
};

const checkPhone = async (page: Page, world: World, engine: string) => {
  await openRoom(page, world);
  // Shot before any assertion, so a run without the menu still records how the row looks.
  await shot(page, `phone-${engine}-light`);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(300);
  await shot(page, `phone-${engine}-dark`);
  const row = await composerRow(page);
  console.log(`${engine} phone row: ${JSON.stringify(row)}`);
  expect(row.names, `${engine}: the phone row is More actions, voice, text, Send`).toEqual(
    PHONE_ROW
  );
  // Moving four controls behind More actions gives the text box more room.
  expect(row.textWidth, `${engine}: the text box gets the freed width`).toBeGreaterThan(200);
  for (const name of PHONE_ROW) {
    // eslint-disable-next-line no-await-in-loop
    await expectTall(button(page, name), `${engine} ${name}`);
  }

  // The menu: four entries, each at least 44 px tall; Escape returns focus to More actions.
  const more = button(page, 'More actions');
  const send = button(page, 'Send message');
  await expectFlat(more);
  await expectFlat(button(page, 'Record voice message'));
  const expectSolidSend = () =>
    expect.soft(send).toHaveCSS('background-color', /^rgb\(/, { timeout: 2_000 });
  await expectSolidSend();
  expect(await hitArea(send, true)).toMatchObject({
    top: true,
    bottom: true,
    start: true,
    end: true,
  });
  await expect(more).toHaveAttribute('aria-haspopup', 'menu');
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  let menu = await openMenu(page);
  await expect(more).not.toHaveCSS('background-color', TRANSPARENT);
  await expect(menu.locator('[role^="menuitem"]')).toHaveText(MENU);
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Formatting' })).toHaveAttribute(
    'aria-checked',
    'false'
  );
  for (const name of MENU) {
    // eslint-disable-next-line no-await-in-loop
    await expectTall(menu.locator('[role^="menuitem"]', { hasText: name }), `${engine} ${name}`);
  }
  await shot(page, `phone-${engine}-dark-menu`, menu);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForTimeout(300);
  await shot(page, `phone-${engine}-light-menu`, menu);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await expect.soft(more).toHaveCSS('outline-style', 'solid', { timeout: 2_000 });
  await expectFlat(more);
  await shot(page, `phone-${engine}-light-focus-visible`);

  // A second tap on More actions closes the menu it opened, and it stays closed; so does a tap at
  // the top of the button's 44 px touch area, past the button's own box. The next tap opens it.
  menu = await openMenu(page);
  await tap(page, more);
  await expect(menu).toBeHidden();
  await page.waitForTimeout(500);
  await expect(menu).toBeHidden();
  menu = await openMenu(page);
  const at = await more.boundingBox();
  if (!at) throw new Error('nothing to tap');
  await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2 - (TARGET / 2 - 1));
  await expect(menu).toBeHidden();
  await page.waitForTimeout(500);
  await expect(menu).toBeHidden();

  // Formatting shows the toolbar and, chosen again, hides it.
  menu = await openMenu(page);
  await tap(page, menu.getByRole('menuitemcheckbox', { name: 'Formatting' }));
  await expect(menu).toBeHidden();
  const toolbar = page.getByRole('toolbar', { name: 'Formatting' });
  await expect(toolbar).toBeVisible();
  // The composer expands to two rows while the toolbar shows; its row of controls stays as it was.
  expect((await composerRow(page, true)).names, `${engine}: the row stays as it was`).toEqual(
    PHONE_ROW
  );
  const bold = button(toolbar, 'Bold');
  await expectFlat(bold);
  await tap(page, textBox(page));
  await page.keyboard.insertText('Bring the launch checklist.');
  await expect(textBox(page)).toBeFocused();
  await expectSolidSend();
  await expectTall(send, `${engine} expanded Send`);
  await shot(page, `phone-${engine}-light-formatting`);
  await tap(page, bold);
  await expect(bold).toHaveAttribute('aria-pressed', 'true');
  await expect(bold).not.toHaveCSS('background-color', TRANSPARENT);
  await expect(textBox(page)).toBeFocused();
  menu = await openMenu(page);
  const formatting = menu.getByRole('menuitemcheckbox', { name: 'Formatting' });
  await expect(formatting).toHaveAttribute('aria-checked', 'true');
  await tap(page, formatting);
  await expect(toolbar).toBeHidden();
  await tap(page, textBox(page));
  await expectFlat(more);
  await shot(page, `phone-${engine}-light-expanded`);
  await page.emulateMedia({ contrast: 'more' });
  await expectFlat(more);
  await expectSolidSend();
  await shot(page, `phone-${engine}-light-opaque-glass`);
  await page.emulateMedia({ contrast: null });

  // Both pop-outs clear a real draft, and the emoji lands in that draft.
  const text = textBox(page);
  const draft = 'Can we bring the maps on Thursday? I can leave a spare set by the door. '
    .repeat(6)
    .trim();
  await text.fill(draft);
  await text.press('End');
  menu = await openMenu(page);
  const menuBox = (await menu.boundingBox())!;
  expect
    .soft(menuBox.y + menuBox.height, 'More actions clears the draft')
    .toBeLessThanOrEqual((await text.boundingBox())!.y);
  await tap(page, menu.getByRole('menuitem', { name: 'Emoji' }));
  await expect(menu).toBeHidden();
  const emoji = page.locator('button[data-emoji-type="emoji"]').first();
  await expect(emoji).toBeVisible();
  const picker = page.locator('[data-popout] > div').filter({ has: emoji });
  const board = (await picker.boundingBox())!;
  expect
    .soft(board.y + board.height, 'Emoji clears the draft')
    .toBeLessThanOrEqual((await text.boundingBox())!.y);
  await shot(page, `phone-${engine}-light-emoji`, emoji);
  const character = await emoji.getAttribute('data-emoji-data');
  await tap(page, emoji);
  await expect(text).toHaveText(`${draft}${character}`);
  await page.keyboard.press('Escape');
  await expect(emoji).toBeHidden();

  const appHeight = () =>
    page.evaluate(() => document.documentElement.style.getPropertyValue('--app-height'));
  for (const { height, keyboardOffset, threeLines } of [
    { height: 550, threeLines: true },
    { height: 550 },
    { height: 460 },
    { height: 844, keyboardOffset: 0 },
    { height: 844, keyboardOffset: 384 },
  ]) {
    await page.setViewportSize({ width: 390, height });
    if (threeLines) {
      // The picker fits above the buttons but not above this three-line draft.
      await text.fill('Bring the maps on Thursday.');
      await text.press('Shift+Enter');
      await page.keyboard.insertText('The spare set is by the door.');
      await text.press('Shift+Enter');
      await page.keyboard.insertText('Meet by the trail at noon.');
    } else {
      await text.fill(draft);
      await text.press('ControlOrMeta+End');
    }
    const before = await text.textContent();
    if (keyboardOffset !== undefined) {
      await page.evaluate(
        (top) => window.__setKeyboardViewport?.(460, top, 'resize'),
        keyboardOffset
      );
      await expect.poll(appHeight).toBe('460px');
    }
    const visibleTop = keyboardOffset ?? 0;
    const visibleBottom = keyboardOffset === undefined ? height : keyboardOffset + 460;
    menu = await openMenu(page);
    if (keyboardOffset !== undefined) await expect.poll(appHeight).toBe('');
    const menuBounds = (await menu.boundingBox())!;
    expect
      .soft(menuBounds.y, `More actions stays in view at ${height}/${visibleTop}`)
      .toBeGreaterThanOrEqual(visibleTop);
    expect.soft(menuBounds.y + menuBounds.height).toBeLessThanOrEqual(visibleBottom);
    if (height === 550 && !threeLines) {
      expect
        .soft(menuBounds.y + menuBounds.height, 'More actions fits above the long draft at 550px')
        .toBeLessThanOrEqual((await text.boundingBox())!.y);
    }
    await tap(page, menu.getByRole('menuitem', { name: 'Emoji' }));
    await expect(emoji).toBeVisible();
    const { y, height: pickerHeight } = (await picker.boundingBox())!;
    const limit =
      height === 550 || keyboardOffset === 384
        ? Math.min((await more.boundingBox())!.y, (await send.boundingBox())!.y)
        : visibleBottom;
    expect
      .soft(y + pickerHeight, `Emoji clears the available controls at ${height}/${visibleTop}`)
      .toBeLessThanOrEqual(limit);
    const choice = (await emoji.boundingBox())!;
    const choiceY = choice.y + choice.height / 2;
    expect(choiceY).toBeGreaterThanOrEqual(visibleTop);
    expect(choiceY).toBeLessThan(visibleBottom);
    const glyph = await emoji.getAttribute('data-emoji-data');
    await tap(page, emoji);
    await expect(text).toHaveText(`${before}${glyph}`);
    await page.keyboard.press('Escape');
    await expect(emoji).toBeHidden();
    if (keyboardOffset !== undefined) {
      await page.evaluate(() => window.__setKeyboardViewport?.(844, 0, 'resize'));
      await expect.poll(appHeight).toBe('');
    }
  }

  // Attach files opens the file picker; the picked file is staged above the composer.
  menu = await openMenu(page);
  const chooser = page.waitForEvent('filechooser');
  await tap(page, menu.getByRole('menuitem', { name: 'Attach files' }));
  await (
    await chooser
  ).setFiles({
    name: 'launch-notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Launch checklist: load test, security review, API page.\n'),
  });
  await expect(menu).toBeHidden();
  await expect(page.getByText('launch-notes.txt').first()).toBeVisible();
};

const checkDesktop = async (page: Page, world: World, engine: string) => {
  await openRoom(page, world);
  // Desktop keeps the controls under the text box. Wait for voice recovery to settle.
  await expect(button(page, 'Record voice message')).toBeEnabled();
  await shot(page, `desktop-${engine}-light`);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme-kind', 'dark');
  await shot(page, `desktop-${engine}-dark`);
  const row = await composerRow(page, true);
  console.log(`${engine} desktop row: ${JSON.stringify(row)}`);
  expect(row.names, `${engine}: desktop buttons in order`).toEqual(DESKTOP_ROW);
  await button(page, 'Formatting').click();
  await expect(page.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
};

/**
 * A page in a new context. Chromium on macOS now and then starts a touch context without its touch
 * emulation (no touch points, a pointer that hovers); such a context is replaced, twice at most.
 */
const newPage = async (browser: Browser, options: BrowserContextOptions) => {
  const attempts = options.hasTouch ? 3 : 1;
  for (let attempt = 1; attempt < attempts; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const context = await browser.newContext(options);
    // eslint-disable-next-line no-await-in-loop
    const page = await context.newPage();
    // eslint-disable-next-line no-await-in-loop
    if (await page.evaluate(() => matchMedia('(hover: none)').matches)) return { context, page };
    console.log(`context ${attempt} started without touch emulation; replacing it`);
    // eslint-disable-next-line no-await-in-loop
    await context.close();
  }
  const context = await browser.newContext(options);
  return { context, page: await context.newPage() };
};

const run = async (browser: Browser, baseURL: string | undefined, engine: string) => {
  const world = await seed(engine);
  const signIn = async (options: BrowserContextOptions) => {
    const { context, page } = await newPage(browser, { ...options, baseURL });
    if (options.hasTouch) await standInVisualViewport(context);
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: world.reader.username,
      password: PASSWORD,
    });
    return { context, page };
  };
  const phone = await signIn(PHONE);
  try {
    await checkPhone(phone.page, world, engine);
  } finally {
    await phone.context.close();
  }
  const desktop = await signIn(DESKTOP);
  try {
    await checkDesktop(desktop.page, world, engine);
  } finally {
    await desktop.context.close();
  }
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

test('the phone composer keeps voice and Send and moves the rest into a menu (Chromium)', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(300_000);
  await run(browser, baseURL, 'chromium');
});

test('the phone composer keeps voice and Send and moves the rest into a menu (WebKit)', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(300_000);
  const browser = await launchWebKit();
  try {
    await run(browser, baseURL, 'webkit');
  } finally {
    await browser.close();
  }
});
