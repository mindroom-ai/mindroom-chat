import { randomUUID } from 'node:crypto';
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
import { modelCatalogStorageKey } from '../../src/app/preferences/accountStorageKeys';
import { DEBUG_MODE_KEY } from '../../src/app/diagnostics/debugMode';
import { openComposerMenu } from '../helpers/attachFiles';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { standInVisualViewport } from '../helpers/keyboardViewport';
import {
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
  setDirectAccountData,
} from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  CHROMIUM_WITH_SCROLLBARS,
} from '../helpers/disposableAccounts';

// On desktop, the text box sits above the controls, and the composer sits 12 px above the bottom
// of the room. The conversation scrolls on beneath that gap. On a phone it sits 8 px above the bottom,
// shows one row at rest, and expands while the user writes. A tap on a control of the expanded
// composer reaches that control even when the press takes focus from the text, as iOS does.
// Who has read the latest message shows at the end of the dock's row above the composer.
// Desktop formatting replaces Aa in place and sends what does not fit to a menu.
// COMPOSER_TWO_ROW_SHOTS=<directory> saves the bottom of the screen in the dark theme.
const PASSWORD = 'composer-two-row-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.COMPOSER_TWO_ROW_SHOTS;

const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  permissions: ['microphone'],
};
const DESKTOP: BrowserContextOptions = { viewport: { width: 1180, height: 800 } };
const MESSAGES = Array.from(
  { length: 18 },
  (_, index) => `Launch check ${index + 1}: the load test, the security review and the API page.`
);
const LAST = MESSAGES[MESSAGES.length - 1] ?? '';

test.use({
  launchOptions: {
    ...CHROMIUM_WITH_SCROLLBARS,
    args: [
      ...CHROMIUM_WITH_SCROLLBARS.args,
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
    ],
  },
});

/** A room or DM the author wrote in, which a second member has read to its latest message. */
const seed = async (section: 'home' | 'direct' = 'home', fixture: string = section) => {
  const author = await registerDisposableUser(`ctr_author_${fixture}_${RUN}`, PASSWORD);
  const follower = await registerDisposableUser(`ctr_follower_${fixture}_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, author.accessToken, {
    name: 'Launch planning',
    preset: section === 'direct' ? 'trusted_private_chat' : 'public_chat',
    invite: section === 'direct' ? [follower.userId] : undefined,
  });
  await joinRoom(HOMESERVER, follower.accessToken, roomId);
  if (section === 'direct') {
    await setDirectAccountData(
      HOMESERVER,
      author.accessToken,
      author.userId,
      follower.userId,
      roomId
    );
  }
  let latest = '';
  for (const body of MESSAGES) {
    // eslint-disable-next-line no-await-in-loop
    latest = await sendRoomMessage(HOMESERVER, author.accessToken, roomId, {
      msgtype: 'm.text',
      body,
    });
  }
  await matrixFetch(
    HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(latest)}`,
    { method: 'POST', accessToken: follower.accessToken, body: '{}' }
  );
  return { author, roomId, section };
};

type World = Awaited<ReturnType<typeof seed>>;

const roomFooter = (page: Page) => page.locator('[data-room-footer][data-footer-of="room"]');
const textBox = (page: Page) => roomFooter(page).locator('[data-editable-name="RoomInput"]');
const button = (page: Page, name: string) =>
  roomFooter(page).getByRole('button', { name, exact: true });
const composer = (page: Page) => page.locator('[data-composer-expanded]');

const signIn = async (
  browser: Browser,
  baseURL: string | undefined,
  world: World,
  options: BrowserContextOptions
) => {
  const context = await browser.newContext({ ...options, baseURL });
  // Lets a phone's page show Safari's keyboard (`__setKeyboardViewport`).
  if (options.hasTouch) await standInVisualViewport(context);
  const page = await context.newPage();
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: world.author.username,
    password: PASSWORD,
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(
    (to) => {
      window.history.pushState(null, '', to);
      window.dispatchEvent(new PopStateEvent('popstate'));
    },
    `/${world.section}/${encodeURIComponent(world.roomId)}`
  );
  await expect(page.getByText(LAST, { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  await expect(button(page, 'Send message')).toBeVisible();
  return { context, page };
};

/** The bottom of the screen, from 260 px above the composer. */
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const viewport = page.viewportSize();
  const box = await roomFooter(page).locator('[data-editor-layout]').boundingBox();
  if (!viewport || !box) return;
  const top = Math.max(0, box.y - 260);
  await page.screenshot({
    path: path.join(SHOTS, `${name}.png`),
    clip: { x: 0, y: top, width: viewport.width, height: viewport.height - top },
  });
};

/** Where the composer's parts are, and what lies under the gap below it. */
const geometry = (page: Page, footer = roomFooter(page)) =>
  footer.evaluate((footer) => {
    const grid = footer.querySelector<HTMLElement>('[data-editor-layout]');
    const editable = footer.querySelector('[data-editable-name="RoomInput"]');
    const send = footer.querySelector('button[aria-label="Send message"]');
    const area = (footer as HTMLElement).offsetParent;
    const frame = grid?.parentElement;
    if (!grid || !editable || !send || !area || !frame) throw new Error('no composer');
    const box = frame.getBoundingClientRect();
    const text = editable.getBoundingClientRect();
    const sendAt = send.getBoundingClientRect();
    const bottom = area.getBoundingClientRect().bottom;
    const under = document.elementFromPoint(box.left + 40, (box.bottom + bottom) / 2);
    return {
      layout: grid.dataset.editorLayout,
      top: box.top,
      height: box.height,
      gapBelow: bottom - box.bottom,
      textHeight: text.height,
      textWidth: text.width,
      sendBelowText: sendAt.top >= text.bottom - 1,
      sendAtEnd: box.right - sendAt.right < 16,
      sendInside: sendAt.left >= box.left && sendAt.right <= box.right,
      // The conversation, not the footer, takes what lies under the gap.
      underIsConversation: !!under && !under.closest('[data-room-footer]') && area.contains(under),
      areaRight: area.getBoundingClientRect().right,
    };
  });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

test('a desktop room keeps text above the controls, while a phone expands on focus', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(300_000);
  const world = await seed();

  // Desktop: two rows, the conversation beneath, the last message above the composer.
  const desktop = await signIn(browser, baseURL, world, DESKTOP);
  try {
    const { page } = desktop;
    const at = await geometry(page);
    console.log(`desktop: ${JSON.stringify(at)}`);
    expect(at.sendAtEnd, 'Send ends the controls row').toBe(true);
    expect(Math.round(at.gapBelow), '12 px under the composer').toBe(12);
    expect(at.underIsConversation, 'the conversation scrolls on beneath the gap').toBe(true);

    // Who has read the latest message: at the end of the dock's row, above the composer.
    const following = page.locator('[data-room-following="true"]');
    await expect(following).toContainText('ctr_follower', { timeout: 30_000 });
    const pill = await following.boundingBox();
    if (!pill) throw new Error('no names');
    const after = await geometry(page);
    expect(await following.evaluate((element) => !element.closest('[data-room-footer]'))).toBe(
      true
    );
    expect(pill.y + pill.height, 'the names sit above the composer').toBeLessThanOrEqual(after.top);
    expect(after.areaRight - (pill.x + pill.width), 'at the end of the row').toBeLessThan(24);
    // With the names shown, the last message is in view and clears the whole dock above the
    // composer (its row is the dock's first child).
    const dockTop = await following.evaluate(
      (element) => element.parentElement?.parentElement?.getBoundingClientRect().top ?? NaN
    );
    await expect
      .poll(
        async () => {
          const last = await page.getByText(LAST, { exact: true }).first().boundingBox();
          if (!last) throw new Error('the last message has no box');
          return { inView: last.y >= 0, clearsDock: last.y + last.height <= dockTop };
        },
        { message: 'the last message is in view above the dock' }
      )
      .toEqual({ inView: true, clearsDock: true });
    // The names take a press at their centre; a little beside them, the press reaches the
    // conversation, not the dock.
    const hits = await following.evaluate((element) => {
      const name = element.querySelector('button');
      const box = name?.getBoundingClientRect();
      if (!name || !box) return { centre: false, beside: false };
      const y = box.top + box.height / 2;
      const beside = document.elementFromPoint(box.left - 6, y);
      // The timeline's scroll container: the room's message list, or the Compact cards.
      const scroller =
        document.querySelector('[data-testid="room-virtual-inner"]')?.parentElement
          ?.parentElement ?? document.querySelector('[data-compact-room-view="true"]');
      return {
        centre: !!document
          .elementFromPoint(box.left + box.width / 2, y)
          ?.closest('button')
          ?.isSameNode(name),
        beside: !!beside && !!scroller?.contains(beside),
      };
    });
    expect(hits, 'the names take presses; beside them the conversation does').toEqual({
      centre: true,
      beside: true,
    });
    const pillBox = await following.locator('button').boundingBox();
    if (!pillBox) throw new Error('no names');
    await page.mouse.click(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2);
    await expect(page.getByRole('heading', { name: 'Read by', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Read by', exact: true })).toBeHidden();
    await page.mouse.move(0, 0);
    await shot(page, 'desktop-empty');

    await textBox(page).click();
    expect((await geometry(page)).height).toBe(at.height);
    await page.keyboard.type('Pack a notebook.');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('Bring a pencil.');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('Meet at noon.');
    const drafted = await geometry(page);
    expect(drafted.textHeight).toBeGreaterThan(at.textHeight);
    expect(
      { empty: at.sendBelowText, multiline: drafted.sendBelowText },
      'Send sits below the text box, with or without a draft'
    ).toEqual({ empty: true, multiline: true });
    expect(drafted.sendAtEnd).toBe(true);
    expect(Math.round(drafted.gapBelow)).toBe(12);
    await shot(page, 'desktop-draft');
  } finally {
    await desktop.context.close();
  }

  // Phone: one row at rest; a tap into the text expands it; taps on its controls land.
  const phone = await signIn(browser, baseURL, world, PHONE);
  try {
    const { page } = phone;
    const tap = async (target: ReturnType<Page['locator']>) => {
      const box = await target.boundingBox();
      if (!box) throw new Error('nothing to tap');
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    };
    const rest = await geometry(page);
    console.log(`phone at rest: ${JSON.stringify(rest)}`);
    await expect(composer(page)).toHaveAttribute('data-composer-expanded', 'false');
    expect(rest.layout).toBe('row');
    expect(rest.sendBelowText, 'Send sits beside the text at rest').toBe(false);
    expect(rest.height, 'as tall as one row').toBeLessThan(60);
    expect(Math.round(rest.gapBelow), '8 px under the composer').toBe(8);
    expect(rest.underIsConversation).toBe(true);
    await shot(page, 'phone-rest');

    await tap(textBox(page));
    await expect(composer(page)).toHaveAttribute('data-composer-expanded', 'true');
    await expect(textBox(page)).toBeFocused();
    const open = await geometry(page);
    console.log(`phone expanded: ${JSON.stringify(open)}`);
    expect(open.layout).toBe('stacked');
    expect(open.sendBelowText).toBe(true);
    expect(Math.round(open.gapBelow)).toBe(8);
    await shot(page, 'phone-expanded');

    // As iOS does, a press on a button takes focus from the text before the button's click.
    await page.evaluate(() => {
      window.addEventListener(
        'pointerdown',
        (event) => {
          if (event.target instanceof Element && event.target.closest('button')) {
            (document.activeElement as HTMLElement | null)?.blur();
          }
        },
        true
      );
    });
    const more = button(page, 'More actions');
    await tap(more);
    const menu = page.getByRole('menu', { name: 'More actions' });
    await expect(menu, 'the tap reached More actions').toBeVisible();
    await expect(composer(page)).toHaveAttribute('data-composer-expanded', 'true');
    // The tap can focus the trigger. Start unfocused so Escape has to restore focus.
    await more.blur();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();

    // Expanded exactly while focus is in the empty composer, a moment after a change settles.
    const expectExpandedWithFocus = async (what: string) => {
      await page.waitForTimeout(600);
      const read = () =>
        page.evaluate(() => {
          const box = document.querySelector('[data-composer-expanded]');
          return {
            expanded: box?.getAttribute('data-composer-expanded') === 'true',
            focus: !!box?.contains(document.activeElement),
          };
        });
      const now = await read();
      expect(now.expanded, what).toBe(now.focus);
      return now;
    };

    // An empty composer whose menu is open stays expanded under it, past the press's hold,
    // although iOS took focus from the text and the menu opened without focus.
    await more.blur();
    await expect(composer(page)).toHaveAttribute('data-composer-expanded', 'false');
    await tap(more);
    await expect(menu).toBeVisible();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.waitForTimeout(600);
    await expect(composer(page), 'open menu keeps it expanded').toHaveAttribute(
      'data-composer-expanded',
      'true'
    );
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();
    await more.blur();
    await expect(composer(page), 'closed and unfocused, it folds').toHaveAttribute(
      'data-composer-expanded',
      'false'
    );

    await tap(textBox(page));
    await expect(composer(page)).toHaveAttribute('data-composer-expanded', 'true');
    await tap(button(page, 'Record voice message'));
    const discard = button(page, 'Discard voice recording');
    await expect(discard, 'the tap reached the microphone').toBeVisible();
    await expect(composer(page)).toHaveAttribute('data-composer-expanded', 'true');
    await tap(discard);
    await expect(discard).toBeHidden();
    await expect(page.getByRole('dialog', { name: 'Discard voice recording?' })).toHaveCount(0);
    // The discard button had focus and is gone: no stale focus keeps the composer expanded.
    console.log(`after discard: ${JSON.stringify(await expectExpandedWithFocus('after discard'))}`);

    await tap(textBox(page));
    await expect(composer(page)).toHaveAttribute('data-composer-expanded', 'true');
    // It ends on an emoji shortcode nothing matches: a query with no menu, which the send
    // by tap must not leave behind.
    const sent = 'Ready for review :zzzznomatch';
    await page.keyboard.type(sent);
    await tap(button(page, 'Send message'));
    await expect(page.getByText(sent, { exact: true }).first()).toBeVisible();
    await expect(textBox(page)).not.toContainText(sent);

    // Focus leaving an empty composer folds it back to one row.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect(composer(page)).toHaveAttribute('data-composer-expanded', 'false');
    expect((await geometry(page)).layout).toBe('row');

    // A room area Safari's keyboard leaves short keeps one row while focused. The layout
    // viewport keeps its upright size there, so no media query sees the keyboard.
    await tap(textBox(page));
    await expect(composer(page)).toHaveAttribute('data-composer-expanded', 'true');
    expect((await geometry(page)).sendBelowText, 'two rows before the keyboard').toBe(true);
    await page.evaluate((visible) => {
      window.__setKeyboardViewport?.(visible, 0, 'resize');
      window.__setKeyboardViewport?.(visible, window.innerHeight - visible, 'scroll');
    }, 260);
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.style.getPropertyValue('--app-height'))
      )
      .toBe('260px');
    expect(await page.evaluate(() => matchMedia('(orientation: landscape)').matches)).toBe(false);
    await expect(textBox(page)).toBeFocused();
    const short = await geometry(page);
    const areaHeight = await page
      .locator('[data-room-footer]')
      .evaluate(
        (footer) => ((footer as HTMLElement).offsetParent as HTMLElement | null)?.clientHeight ?? 0
      );
    console.log(`phone short area ${areaHeight}px: ${JSON.stringify(short)}`);
    expect(areaHeight).toBeLessThanOrEqual(240);
    expect(short.sendBelowText, 'one row in a short area').toBe(false);
  } finally {
    await phone.context.close();
  }
});

const boxOf = async (what: string, locator: Locator) => {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`no box for ${what}`);
  return box;
};

const formattingToolbar = (page: Page) =>
  roomFooter(page).getByRole('toolbar', { name: 'Formatting' });

const widths = (page: Page) =>
  roomFooter(page).evaluate((footer) => {
    const frame = footer.querySelector('[data-editor-layout]')?.parentElement;
    return {
      frame: frame?.getBoundingClientRect().width ?? 0,
      viewport: window.innerWidth,
      area: (footer as HTMLElement).offsetParent?.clientHeight ?? 0,
    };
  });

// The sidebar and gutters take some of the window width. Resize the window, not the editor.
const resizeComposer = (page: Page, target: number) =>
  expect
    .poll(
      async () => {
        const { frame, viewport } = await widths(page);
        const shift = Math.round(target - frame);
        if (Math.abs(shift) > 1) {
          await page.setViewportSize({ width: viewport + shift, height: 900 });
        }
        return Math.abs(shift);
      },
      { message: `the composer frame is within 1 px of ${target}px` }
    )
    .toBeLessThanOrEqual(1);

/** The toolbar in a row of its own under the text box and above `control`, the controls row. */
const expectOwnRow = async (page: Page, what: string, control: Locator) => {
  const toolbarBox = await boxOf('the toolbar', formattingToolbar(page));
  const text = await boxOf('the text box', textBox(page));
  expect(toolbarBox.y, `${what}: the toolbar sits under the text box`).toBeGreaterThanOrEqual(
    text.y + text.height - 1
  );
  expect(
    toolbarBox.y + toolbarBox.height,
    `${what}: the toolbar sits above the controls row`
  ).toBeLessThanOrEqual((await boxOf('a control', control)).y);
};

const expectInlineGeometry = async (page: Page, toolbar: Locator, footer = roomFooter(page)) => {
  const at = await geometry(page, footer);
  expect(at.sendBelowText).toBe(true);
  expect(at.sendInside).toBe(true);
  const send = await boxOf(
    'Send',
    footer.getByRole('button', { name: 'Send message', exact: true })
  );
  const atToolbar = await boxOf('formatting toolbar', toolbar);
  expect(Math.abs(atToolbar.y + atToolbar.height / 2 - send.y - send.height / 2)).toBeLessThan(2);
  const overlaps = await footer.locator('[data-editor-layout] button').evaluateAll((nodes) => {
    const controls = nodes
      .map((node) => node.getBoundingClientRect())
      .sort((a, b) => a.left - b.left);
    return controls.some((box, index) =>
      controls
        .slice(index + 1)
        .some(
          (next) => box.right > next.left + 0.5 && box.top < next.bottom && next.top < box.bottom
        )
    );
  });
  expect(overlaps, 'toolbar controls do not overlap even in a narrow pane').toBe(false);
  return send;
};

test('desktop formatting stays inline through resize and formats selected text from overflow', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const world = await seed('direct');
  const desktop = await signIn(browser, baseURL, world, { viewport: { width: 1600, height: 900 } });
  try {
    const { page } = desktop;
    const formatting = button(page, 'Formatting');
    const toolbar = formattingToolbar(page);
    const overflow = button(page, 'More formatting');
    const menu = page.getByRole('menu', { name: 'More formatting' });
    const collapse = button(page, 'Hide formatting');
    const send = button(page, 'Send message');
    const text = textBox(page);
    const draft = 'An inline formatted draft';
    const formats = toolbar.locator('button[aria-pressed]');
    await text.fill(draft);
    const closed = await geometry(page);
    const closedSend = await boxOf('Send', send);
    expect(await send.evaluate((node) => getComputedStyle(node).backdropFilter)).not.toBe('none');
    const aa = await boxOf('Aa', formatting);
    await formatting.press('Enter');
    await expect(toolbar.getByRole('button', { name: 'Bold' })).toBeFocused();
    await expect(formats).toHaveCount(11);
    const wideNames = await formats.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('aria-label'))
    );
    expect((await boxOf('toolbar', toolbar)).x).toBeCloseTo(aa.x);
    expect(await expectInlineGeometry(page, toolbar)).toEqual(closedSend);
    expect((await geometry(page)).height).toBe(closed.height);
    await shot(page, 'desktop-formatting-inline');

    await resizeComposer(page, 440);
    await expect(overflow).toBeVisible();
    const narrowSend = await expectInlineGeometry(page, toolbar);
    expect((await geometry(page)).height).toBe(closed.height);
    await overflow.press('Enter');
    const entries = menu.getByRole('menuitemcheckbox');
    const expectAllFormats = async () => {
      const inlineNames = await formats.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute('aria-label'))
      );
      expect([...inlineNames, ...(await entries.allTextContents())]).toEqual(wideNames);
      return inlineNames.length;
    };
    const narrowCount = await expectAllFormats();
    const narrowMenu = await boxOf('overflow menu', menu);
    await resizeComposer(page, 480);
    await expect.poll(() => formats.count()).toBeGreaterThan(narrowCount);
    await expect(menu).toBeVisible();
    await expectAllFormats();
    await expect.poll(async () => (await boxOf('overflow menu', menu)).x).not.toBe(narrowMenu.x);
    await resizeComposer(page, 760);
    await expect(formats).toHaveCount(11);
    await expect(menu).toBeHidden();
    await expect(collapse).toBeFocused();

    await resizeComposer(page, 440);
    expect(await expectInlineGeometry(page, toolbar)).toEqual(narrowSend);
    await overflow.press('Enter');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(overflow).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(formatting).toBeFocused();
    expect(await boxOf('Send', send)).toEqual(narrowSend);
    expect((await geometry(page)).height).toBe(closed.height);

    // Pointer activation preserves the editor selection, including through the portaled menu.
    await text.press('ControlOrMeta+a');
    await formatting.click();
    await overflow.click();
    await menu.getByRole('menuitemcheckbox', { name: 'Ordered List', exact: true }).click();
    await expect(text).toBeFocused();
    await expect(text.locator('ol')).toHaveText(draft);
    await send.click();
    await expect(page.locator('[data-message-id] ol').filter({ hasText: draft })).toBeVisible();
  } finally {
    await desktop.context.close();
  }
});

test('phone formatting keeps its own row while tablets keep formatting inline in a short viewport', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const world = await seed('direct', 'direct_phone');
  // A phone keeps the toolbar in its own row, even with a frame wide enough to hold it.
  const phone = await signIn(browser, baseURL, world, {
    ...PHONE,
    viewport: { width: 700, height: 900 },
  });
  try {
    const { page } = phone;
    const tap = async (target: Locator) => {
      const box = await boxOf('a control', target);
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    };
    const more = button(page, 'More actions');
    await tap(more);
    await tap(page.getByRole('menuitemcheckbox', { name: 'Formatting' }));
    await expect(formattingToolbar(page)).toBeVisible();
    await expect(composer(page)).toHaveAttribute('data-composer-expanded', 'true');
    await expectOwnRow(page, 'phone', more);

    await page.setViewportSize({ width: 900, height: 1100 });
    await expect(button(page, 'Hide formatting')).toBeVisible();
    await expectInlineGeometry(page, formattingToolbar(page));

    // Coarse pointer and off the phone size class, even a short landscape viewport keeps text above.
    await page.setViewportSize({ width: 1600, height: 480 });
    expect(
      await page.evaluate(
        () =>
          matchMedia('(orientation: landscape) and (max-height: 500px) and (pointer: coarse)')
            .matches
      )
    ).toBe(true);
    expect((await widths(page)).area).toBeGreaterThan(240);
    await expect(async () => {
      await expectInlineGeometry(page, formattingToolbar(page));
    }).toPass({ timeout: 2_000 });

    await page.setViewportSize({ width: 700, height: 900 });
    await expect(more).toBeVisible();
    await expect(button(page, 'Hide formatting')).toHaveCount(0);
    await expectOwnRow(page, 'phone again', more);
  } finally {
    await phone.context.close();
  }
});

test('an agent room keeps all composer controls reachable at narrow and wide widths', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const reader = await registerDisposableUser(`format_reader_${Date.now()}`, randomUUID());
  const agent = await registerAgentAccount(HOMESERVER, 'format_helper');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Sketch planning',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  await sendStateEvent(HOMESERVER, reader.accessToken, roomId, 'io.mindroom.thread_mode', '', {
    mode: 'thread',
  });
  const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Meet in the studio.',
  });

  // Use the real model chip from a cached catalog; no live model or edit request is needed.
  const catalog = {
    runtime: { userId: agent.userId, deviceId: 'FIXTURE', curveKey: 'fixture' },
    agentUserIds: [agent.userId],
    supportsRootModel: true,
    models: [
      {
        key: 'sketch',
        id: 'sketch',
        display_name: 'Sketch',
        provider: 'sample',
        reasoning_levels: ['low', 'high'],
        reasoning_default: 'low',
      },
    ],
    inherited: [],
  };
  await page.addInitScript(
    ({ key, value, debugKey }) => {
      localStorage.setItem('mindroom.threadColumn.layout', '"beside"');
      localStorage.setItem(debugKey, '1');
      localStorage.setItem(key, value);
    },
    {
      debugKey: DEBUG_MODE_KEY,
      key: modelCatalogStorageKey(reader.userId),
      value: JSON.stringify({ version: 1, rooms: { [roomId]: [catalog] } }),
    }
  );
  // An inert, distinct origin keeps these status routes out of the app's service worker.
  const api = 'http://127.0.0.1:29597';
  await context.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as Record<string, unknown>;
    await route.fulfill({
      response,
      json: { ...config, mindroom: { computers: { apiUrl: api } } },
    });
  });
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  };
  const responses = new Map([
    ['/api/client-sessions/health', { status: 'ok', service: 'mindroom' }],
    ['/api/client-sessions', { session_token: randomUUID(), expires_at: Date.now() / 1000 + 3600 }],
    [
      '/api/composer/v1/status',
      { enabled: true, max_text_chars: 1000, max_instruction_chars: 100 },
    ],
    ['/api/dictation/v1/status', { enabled: true }],
  ]);
  await context.route(`${api}/**`, (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const json = responses.get(new URL(request.url()).pathname);
    return route.fulfill({ status: json ? 200 : 404, headers: cors, json: json ?? {} });
  });
  await page.setViewportSize({ width: 1180, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  const roomPath = `/home/${encodeURIComponent(roomId)}/`;
  const navigate = (path: string) =>
    page.evaluate((route) => {
      window.history.pushState(null, '', route);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, path);
  await navigate(roomPath);
  await page
    .locator('[data-room-view-switch][aria-pressed="true"]')
    .filter({ visible: true })
    .click();

  const text = textBox(page);
  const draft = 'Bring a sketch.';
  const formatting = button(page, 'Formatting');
  const toolbar = formattingToolbar(page);
  const checkModel = async (scope: Locator, name: RegExp, dialogName = name) => {
    const model = scope.getByRole('button', { name });
    await model.click();
    const picker = page.getByRole('dialog', { name: dialogName });
    await expect(picker.getByRole('option', { name: /Sketch/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(picker).toBeHidden();
  };
  const modelName = /^Choose model for the next thread/;
  const threadModelName = /^Choose model(?:,|$)/;
  const checkThreadModel = () => checkModel(thread, threadModelName, /^Model for this thread/);
  const room = roomFooter(page);
  const roomModel = room.getByRole('button', { name: modelName });
  const checkActions = async () => {
    const menu = await openComposerMenu(page, room);
    await expect(menu.getByRole('menuitem', { name: 'Create poll', exact: true })).toBeEnabled();
    await expect(
      menu.getByRole('menuitem', { name: 'Attach app logs', exact: true })
    ).toBeEnabled();
    const voice = menu.getByRole('menuitem', { name: 'Record voice message', exact: true });
    await expect(voice).toBeEnabled();
    await expect(voice).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+Space');
    await expect(voice.locator('kbd[data-keys]')).toHaveAttribute(
      'data-keys',
      process.platform === 'darwin' ? '⌃⇧Space' : 'Ctrl+Shift+Space'
    );
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  };
  const expectFullControls = async () => {
    await expect(button(page, 'AI edit')).toBeVisible({ timeout: 20_000 });
    await expect(button(page, 'Dictate')).toBeVisible();
    await expect(roomModel).toBeVisible();
  };
  await text.fill(draft);
  await expectFullControls();
  await checkModel(room, modelName);
  await checkActions();
  await formatting.click();
  await checkModel(room, modelName);
  await expectInlineGeometry(page, toolbar);
  await button(page, 'Hide formatting').click();
  await checkModel(room, modelName);

  await navigate(`${roomPath}?threadId=${encodeURIComponent(rootId)}`);
  const column = page.getByTestId('thread-column');
  const thread = column.locator('[data-footer-of="thread"]');
  const threadText = thread.locator('[data-editable-name="RoomInput"]');
  const threadDraft = 'Thread-only draft.';
  const threadFormatting = thread.getByRole('button', { name: 'Formatting', exact: true });
  const splitter = column.getByRole('separator');
  await splitter.press('Home');
  await threadText.fill(threadDraft);
  await expect(thread.getByRole('button', { name: 'AI edit', exact: true })).toBeVisible();
  await expect(thread.getByRole('button', { name: 'Dictate', exact: true })).toBeVisible();
  await checkThreadModel();
  const threadSend = await expectInlineGeometry(page, threadFormatting, thread);
  await threadFormatting.click();
  await expect(thread.getByRole('button', { name: 'More formatting' })).toBeVisible();
  expect(
    await expectInlineGeometry(page, thread.getByRole('toolbar', { name: 'Formatting' }), thread)
  ).toEqual(threadSend);
  await checkThreadModel();
  await thread.getByRole('button', { name: 'Hide formatting', exact: true }).click();
  await checkThreadModel();
  await splitter.press('End');
  await expect.poll(() => room.evaluate((footer) => footer.clientWidth)).toBe(360);
  await expect(text).toHaveText(draft);
  await expectFullControls();
  await formatting.click();
  await expect(button(page, 'More formatting')).toBeVisible();
  await expectInlineGeometry(page, toolbar);

  const dismissAt = async (name: string, destination = button(page, name)) => {
    const menu = page.getByRole('menu', { name, exact: true });
    await button(page, name).click();
    await expect(menu).toBeVisible();
    const { x, y, width, height } = await boxOf(name, destination);
    // The backdrop, not the covered trigger, receives this press.
    await page.mouse.click(x + width / 2, y + height / 2);
    await expect(menu).toBeHidden();
  };
  await text.fill(draft);
  await text.press('ControlOrMeta+b');
  await dismissAt('More formatting');
  await page.keyboard.press('Space');
  await page.keyboard.press('Period');
  await expect(text).toHaveText(`${draft} .`);
  await dismissAt('More actions');
  await page.keyboard.press('Space');
  await page.keyboard.press('Period');
  await expect(text).toHaveText(`${draft} . .`);
  await expect(text.locator('strong')).toHaveText('. .');
  await expect(threadText).toHaveText(threadDraft);
  await dismissAt('More actions', threadText);
  await expect(text).not.toBeFocused();

  const send = button(page, 'Send message');
  await page.setViewportSize({ width: (await widths(page)).viewport, height: 240 });
  await expect.poll(async () => (await widths(page)).area).toBeLessThanOrEqual(240);
  await expect.poll(() => room.evaluate((footer) => footer.clientWidth)).toBe(360);
  await expectFullControls();
  await expectInlineGeometry(page, toolbar);
  await send.click({ trial: true });

  // Use the app's Page Zoom and keep the thread split at its minimum in RTL.
  await page.setViewportSize({ width: 1770, height: 1350 });
  await page
    .getByRole('button', { name: /^Open account menu for / })
    .first()
    .click();
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await settings.locator('[data-setting-id="pageZoom"]').getByRole('button').click();
  await page.getByRole('menuitemradio', { name: '150%', exact: true }).click();
  await expect(page.locator('html')).toHaveCSS('font-size', '24px');
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
  });
  await splitter.press('End');
  await expectFullControls();
  await expect.poll(() => room.evaluate((footer) => footer.clientWidth)).toBe(360);
  await expect(button(page, 'More formatting')).toBeVisible();
  const before = await expectInlineGeometry(page, toolbar);
  expect((await boxOf('leading model picker', roomModel)).x).toBeGreaterThan(before.x);
  await roomModel.click({ trial: true });
  await button(page, 'More formatting').click({ trial: true });
  await button(page, 'Hide formatting').click({ trial: true });
  await button(page, 'Dictate').click({ trial: true });
  await send.click({ trial: true });

  // Navigation and Members can leave less room than the ordinary conversation pane.
  await navigate(roomPath);
  await page.evaluate(() => {
    document.documentElement.dir = 'ltr';
  });
  await button(page, 'Hide formatting').click();
  const checkAtMax = async (handle: Locator) => {
    await handle.press('End');
    const max = (await handle.getAttribute('aria-valuemax')) ?? '';
    await expect(handle).toHaveAttribute('aria-valuenow', max);
    await expect(page.locator('[data-panel-motion]')).toHaveCount(0);
    await expectFullControls();
    await expect(formatting.getByText('Aa', { exact: true })).toBeVisible();
    const sendAt = await expectInlineGeometry(page, formatting);
    await formatting.click();
    const more = button(page, 'More formatting');
    await expect(more).toBeVisible();
    expect(await expectInlineGeometry(page, toolbar)).toEqual(sendAt);
    for (const control of await room.locator('[data-editor-layout]').getByRole('button').all()) {
      // eslint-disable-next-line no-await-in-loop
      await control.click({ trial: true });
    }
    await more.click();
    await expect(page.getByRole('menu', { name: 'More formatting' })).toBeVisible();
    await page.keyboard.press('Escape');
    await button(page, 'Hide formatting').click();
    // The trial click can briefly scale Send even after the pointer has moved away.
    await expect.poll(() => boxOf('Send', send)).toEqual(sendAt);
    await expectInlineGeometry(page, formatting);
  };
  const nav = page.getByRole('separator', { name: 'Resize navigation panel' });
  await page.setViewportSize({ width: 940, height: 900 });
  await checkAtMax(nav);
  await page.setViewportSize({ width: 1032, height: 900 });
  await nav.press('Home');
  // Widening the row can bring the saved Members panel back beside the room.
  const showMembers = page.getByRole('button', { name: 'Show Members', exact: true });
  if (await showMembers.isVisible()) await showMembers.click();
  await checkAtMax(page.getByRole('separator', { name: 'Resize member panel' }));
});
