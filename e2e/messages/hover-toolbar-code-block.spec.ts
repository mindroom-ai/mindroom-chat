import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { activeAccountButtonNamePattern, loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import { buildLoginPath } from '../env';
import {
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

// In a thread, a reply that continues the one above shows no sender line, and one that starts
// with a code block has the block's Wrap lines, Expand and Copy code buttons at the top of its
// row. When that row's top is under the room header and the thread's banner, its hover toolbar
// moves down into the row; it must not land on those buttons, nor go back under the header. Set
// E2E_SCREENSHOT_DIR to save the row at each scroll position.

const PASSWORD = 'hover-toolbar-code-block-password';
const SCREENSHOT = process.env.E2E_SCREENSHOT_DIR;
const BUTTONS = ['Wrap lines', 'Expand', 'Copy code'];

const code = Array.from(
  { length: 60 },
  (_, index) => `export const value${index} = compute(${index});`
).join('\n');
const codeMessage = {
  msgtype: 'm.text',
  body: `\`\`\`ts\n${code}\n\`\`\``,
  format: 'org.matrix.custom.html',
  formatted_body: `<pre><code class="language-ts">${code}\n</code></pre>\n`,
};

const signIn = async (page: Page, username: string) => {
  await page.goto(buildLoginPath(HOMESERVER));
  await expect(page.locator('input[name="serverInput"]')).toHaveValue(HOMESERVER, {
    timeout: 60_000,
  });
  await page.locator('input[name="usernameInput"]').fill(username);
  await page.locator('input[name="passwordInput"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(page.getByRole('button', { name: activeAccountButtonNamePattern })).toBeVisible({
    timeout: 120_000,
  });
};

/** Waits two frames, for the toolbar's placement to settle after a scroll or a hover. */
const twoFrames = (page: Page) =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );

type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test('the hover toolbar keeps off the code block buttons of a row without a sender line', async ({
  page,
  context,
}) => {
  test.setTimeout(300_000);
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 800 });

  const username = `hovercode_${Date.now().toString(36)}`;
  const { access_token: token } = await matrixFetch<{ access_token: string }>(
    HOMESERVER,
    '/register',
    {
      method: 'POST',
      body: JSON.stringify({ username, password: PASSWORD, auth: { type: 'm.login.dummy' } }),
    }
  );
  const helper = await registerAgentAccount(HOMESERVER, 'helper');
  const roomId = await createPrivateRoom(HOMESERVER, token, {
    name: 'Hover Toolbar Code',
    topic: 'A code block that continues a message',
    invite: [helper.userId],
  });
  await joinRoom(HOMESERVER, helper.accessToken, roomId);
  const send = (accessToken: string, content: Record<string, unknown>) =>
    sendRoomMessage(HOMESERVER, accessToken, roomId, content, 'hover-toolbar-code-block');
  const rootId = await send(token, { msgtype: 'm.text', body: 'Show me the module' });
  const inThread = {
    rel_type: 'm.thread',
    event_id: rootId,
    is_falling_back: true,
    'm.in_reply_to': { event_id: rootId },
  };
  for (let index = 0; index < 12; index += 1) {
    await send(token, {
      msgtype: 'm.text',
      body: `Earlier note ${index}`,
      'm.relates_to': inThread,
    });
  }
  await send(helper.accessToken, {
    msgtype: 'm.text',
    body: 'Here is the module:',
    'm.relates_to': inThread,
  });
  const codeId = await send(helper.accessToken, { ...codeMessage, 'm.relates_to': inThread });
  // Enough after it for the timeline to scroll the row up under the header.
  for (let index = 0; index < 40; index += 1) {
    await send(token, { msgtype: 'm.text', body: `Later note ${index}`, 'm.relates_to': inThread });
  }

  await signIn(page, username);
  await page.goto(`/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`);

  const row = page.locator(`[data-message-id="${codeId}"]`).first();
  const block = row.locator('pre');
  await expect(block.getByRole('button', { name: 'Expand', exact: true })).toBeVisible({
    timeout: 60_000,
  });
  // The row continues the message above: no sender line.
  await expect(row.locator('[data-message-sender-line]')).toHaveCount(0);

  // The row's top 60 px below the header's lower edge (the timeline's scroll padding), at that
  // edge, then 10 to 50 px under it; at every position the toolbar stays clear of the code block's
  // buttons.
  const blocked: string[] = [];
  for (const under of [-60, 0, 10, 20, 30, 40, 50]) {
    // Scrolled until the row is there: the timeline may still settle after a jump.
    let covered = 0;
    await expect(async () => {
      covered = await row.evaluate((element, by) => {
        let scroller = element.parentElement;
        while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) {
          scroller = scroller.parentElement;
        }
        if (!scroller) throw new Error('The row has no scroller');
        const line =
          scroller.getBoundingClientRect().top +
          Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop);
        scroller.scrollBy({
          top: element.getBoundingClientRect().top - line + by,
          behavior: 'instant',
        });
        return line;
      }, under);
      await twoFrames(page);
      const rowTop = (await row.boundingBox())?.y ?? 0;
      expect(Math.abs(rowTop - (covered - under))).toBeLessThan(1);
    }, 'the timeline scrolls the row under the header').toPass({ timeout: 15_000 });
    const box = await block.boundingBox();
    if (!box) throw new Error('The code block has no box');
    await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 200));
    const reply = row.locator('button[aria-label="Reply"]');
    await expect(reply).toBeVisible();
    // Let the placement settle after the scroll.
    await twoFrames(page);
    // The toolbar's pill (around the row of its buttons) stays below the header and inside its
    // row's bottom, and touches none of the code block's buttons.
    const bar = await reply.evaluate((element) => {
      const { x, y, width, height } = element.parentElement!.parentElement!.getBoundingClientRect();
      return { x, y, width, height };
    });
    const rowBox = await row.boundingBox();
    expect(bar.y, `the toolbar's top at ${under} px`).toBeGreaterThanOrEqual(covered - 1);
    expect(bar.y + bar.height, `the toolbar's bottom at ${under} px`).toBeLessThanOrEqual(
      (rowBox?.y ?? 0) + (rowBox?.height ?? 0)
    );
    for (const name of BUTTONS) {
      const button = await block.getByRole('button', { name, exact: true }).boundingBox();
      expect(button, `${name} at ${under} px`).not.toBeNull();
      if (button && overlaps(bar, button)) blocked.push(`${name} at ${under} px`);
    }
    if (SCREENSHOT) {
      await page.screenshot({
        path: `${SCREENSHOT}/hover-toolbar-code-block-${under}.png`,
        clip: { x: 0, y: 0, width: 1280, height: 400 },
      });
    }
  }
  expect(blocked).toEqual([]);

  // Expand and Copy code take a click.
  await block.getByRole('button', { name: 'Expand', exact: true }).click({ timeout: 5_000 });
  await expect(block.getByRole('button', { name: 'Collapse', exact: true })).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  await block.getByRole('button', { name: 'Copy code', exact: true }).click({ timeout: 5_000 });
  await expect(block.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();

  const fold = row.getByRole('button', { name: 'Show full message', exact: true });
  if (await fold.isVisible()) await fold.click();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const point = await row.evaluate((element) => {
    const scroller = element.closest('[data-thread-header-scroller]')!;
    const edge =
      scroller.getBoundingClientRect().top +
      Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop);
    scroller.scrollBy({
      top: element.getBoundingClientRect().top - edge + 120,
      behavior: 'instant',
    });
    return { x: element.getBoundingClientRect().left + 60, y: edge + 16 };
  });
  await twoFrames(page);
  await page.mouse.move(point.x, point.y);
  const pill = row.locator('[data-message-toolbar]');
  await expect(pill).toBeVisible();
  await twoFrames(page);

  // Read the whole pill before scroll events or rAF can correct its position.
  const { samples, stickyTop, end, rowBottom, hitBody } = await pill.evaluate((element) => {
    const row = element.closest('[data-message-reading-row]')!;
    const scroller = row.closest('[data-thread-header-scroller]')!;
    const stickyTop =
      scroller.getBoundingClientRect().top +
      Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop) +
      6;
    const read = () => ({
      row: row.getBoundingClientRect().top,
      pill: element.getBoundingClientRect().top,
    });
    const samples = [0, 32, 32, -48, -16].map((top) => {
      scroller.scrollBy({ top, behavior: 'instant' });
      return read();
    });
    const { left, width, bottom } = element.getBoundingClientRect();
    const hit = document.elementFromPoint(left + width / 2, bottom + 12);
    scroller.scrollBy({
      top: row.getBoundingClientRect().bottom - bottom + 8,
      behavior: 'instant',
    });
    const end = element.getBoundingClientRect();
    return {
      samples,
      stickyTop,
      end: { top: end.top, bottom: end.bottom },
      rowBottom: row.getBoundingClientRect().bottom,
      hitBody: row.contains(hit) && !element.parentElement!.contains(hit),
    };
  });
  const [start, down, fartherDown, up] = samples;
  expect(Math.abs(start!.pill - stickyTop)).toBeLessThanOrEqual(1);
  expect(fartherDown!.row).toBeLessThan(down!.row - 30);
  expect(up!.row).toBeGreaterThan(fartherDown!.row + 46);
  for (const { pill: top } of samples) expect(Math.abs(top - start!.pill)).toBeLessThanOrEqual(1);
  expect(hitBody).toBe(true);
  expect(end.top).toBeLessThan(start!.pill - 1);
  expect(end.bottom).toBeLessThanOrEqual(rowBottom + 1);
});

/** Scroll a continuation partly under its header, or back into the clear. */
async function positionShortCodeRow(row: Locator, offset: number) {
  await expect(async () => {
    const distance = await row.evaluate((element, by) => {
      const scroller = element.closest('[data-message-scrollport]');
      if (!scroller) throw new Error('Message has no timeline scrollport');
      const edge =
        scroller.getBoundingClientRect().top +
        parseFloat(getComputedStyle(scroller).scrollPaddingTop);
      scroller.scrollBy({
        top: element.getBoundingClientRect().top - edge + by,
        behavior: 'instant',
      });
      return edge - element.getBoundingClientRect().top;
    }, offset);
    expect(Math.abs(distance - offset)).toBeLessThan(1);
  }).toPass({ timeout: 15_000 });
}

for (const surface of ['room', 'thread'] as const) {
  test(`the hover toolbar leaves short code controls reachable under the ${surface} header`, async ({
    page,
  }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    await page.setViewportSize({ width: 1280, height: 800 });
    await seedSettings(page, { isPeopleDrawer: false, messageLayout: 0 });
    const user = await registerDisposableUser(`short_code_${randomUUID()}`, PASSWORD);
    const roomId = await createRoom(HOMESERVER, user.accessToken, { name: 'Orbit workshop' });
    const send = (content: Record<string, unknown>) =>
      sendRoomMessage(HOMESERVER, user.accessToken, roomId, { msgtype: 'm.text', ...content });
    const root = await send({ body: 'Workshop notes' });
    const relation =
      surface === 'thread'
        ? {
            'm.relates_to': {
              rel_type: 'm.thread',
              event_id: root,
              is_falling_back: true,
              'm.in_reply_to': { event_id: root },
            },
          }
        : {};
    await send({ body: 'Example orbit plan:', ...relation });
    // Wide enough to reach the pill horizontally, but short enough not to fit it below the buttons.
    const source =
      'const plan = scheduleOrbit({ phase: workshop.rehearsal, equipment: supplies.telescope });';
    const target = await send({
      ...relation,
      body: `\`\`\`js\n${source}\n\`\`\``,
      format: 'org.matrix.custom.html',
      formatted_body: `<pre><code class="language-javascript">${source}\n</code></pre>`,
    });
    const adjacent = await send({
      ...relation,
      body: 'Workshop reference',
      format: 'org.matrix.custom.html',
      formatted_body: '<a href="https://example.invalid/workshop">Workshop reference</a>',
    });
    // Give the timeline enough history to scroll the example past the header.
    for (let index = 0; index < 32; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- Ordered Matrix history.
      await send({ body: `Notebook entry ${index + 1}\nAnother sample note`, ...relation });
    }

    await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
    await seedRoomOverviewState({ page, roomId, userId: user.userId, viewMode: 'classic' });
    const query = surface === 'thread' ? `?threadId=${encodeURIComponent(root)}` : '';
    await page.goto(`/home/${encodeURIComponent(roomId)}/${encodeURIComponent(target)}/${query}`, {
      waitUntil: 'domcontentloaded',
    });
    const scope = surface === 'thread' ? page.locator('[data-thread-header-scroller]') : page;
    const row = scope.locator(`[data-message-id="${target}"]`).first();
    const block = row.locator('pre');
    const wrap = block.getByRole('button', { name: 'Wrap lines', exact: true });
    const copy = block.getByRole('button', { name: 'Copy code', exact: true });
    const toolbar = row.locator('[data-message-toolbar]');
    await expect(copy).toBeVisible();
    await expect(row.locator('[data-message-sender-line]')).toHaveCount(0);

    await positionShortCodeRow(row, 7);
    await block.hover({ position: { x: 36, y: 45 } });
    await expect(toolbar).toHaveCount(1);
    await expect(toolbar).toBeHidden();
    await wrap.click();
    await expect(wrap).toHaveAttribute('aria-pressed', 'false');
    await copy.click();
    await expect(block.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();

    await page.mouse.move(4, 4);
    await row.focus();
    await expect(toolbar).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(toolbar.locator('button:focus')).toHaveCount(1);
    await page.keyboard.press('Shift+Tab');
    await expect(row).toBeFocused();
    await page.keyboard.press('Shift+F10');
    await expect(page.getByRole('menuitem', { name: 'Copy Text', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(row).toBeFocused();
    await row.blur();

    await positionShortCodeRow(row, -65);
    await block.hover({ position: { x: 36, y: 45 } });
    await expect(toolbar).toBeVisible();
    await scope
      .locator(`[data-message-id="${adjacent}"]`)
      .first()
      .getByRole('link', { name: 'Workshop reference', exact: true })
      .click({ trial: true });
  });
}
