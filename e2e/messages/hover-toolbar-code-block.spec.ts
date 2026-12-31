import { expect, test, type Locator, type Page } from '@playwright/test';
import { activeAccountButtonNamePattern } from '../helpers/auth';
import { buildLoginPath } from '../env';
import {
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
} from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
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
const brokenDiagram = {
  msgtype: 'm.text',
  body: '```mermaid\ngraph TD\n  A[\n```',
  format: 'org.matrix.custom.html',
  formatted_body: '<pre><code class="language-mermaid">graph TD\n  A[\n</code></pre>',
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

const scrollUnderHeader = async (page: Page, row: Locator, under: number) => {
  let covered = 0;
  // The timeline may still settle after a jump.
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
  return covered;
};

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
  // Keep the tall block's fold button away from the short block's toolbar.
  await send(helper.accessToken, {
    msgtype: 'm.text',
    body: 'One more example:\nThis one fits on a single line.\nHere it is:',
    'm.relates_to': inThread,
  });
  // The one-line block is wide enough for its buttons to reach the pill.
  const source =
    'const plan = scheduleOrbit({ phase: workshop.rehearsal, equipment: supplies.telescope });';
  const shortCodeId = await send(helper.accessToken, {
    msgtype: 'm.text',
    body: `\`\`\`js\n${source}\n\`\`\``,
    format: 'org.matrix.custom.html',
    formatted_body: `<pre><code class="language-javascript">${source}\n</code></pre>`,
    'm.relates_to': inThread,
  });
  await send(token, { msgtype: 'm.text', body: 'Can you diagram it?', 'm.relates_to': inThread });
  const diagramId = await send(helper.accessToken, { ...brokenDiagram, 'm.relates_to': inThread });
  // Enough after it for the timeline to scroll the row up under the header.
  for (let index = 0; index < 40; index += 1) {
    await send(token, { msgtype: 'm.text', body: `Later note ${index}`, 'm.relates_to': inThread });
  }

  await signIn(page, username);
  await page.goto(`/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`);
  // The completed turn initially shows only the last reply.
  await page.getByRole('button', { name: '3 earlier messages', exact: true }).click({
    timeout: 60_000,
  });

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
    const covered = await scrollUnderHeader(page, row, under);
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

  const shortRow = page.locator(`[data-message-id="${shortCodeId}"]`).first();
  const shortBlock = shortRow.locator('pre');
  const wrap = shortBlock.getByRole('button', { name: 'Wrap lines', exact: true });
  const copy = shortBlock.getByRole('button', { name: 'Copy code', exact: true });
  const shortToolbar = shortRow.locator('[data-message-toolbar]');
  await expect(copy).toBeVisible();
  await expect(shortRow.locator('[data-message-sender-line]')).toHaveCount(0);

  // Check both hover positions before clicking can change focus.
  await scrollUnderHeader(page, shortRow, -65);
  await shortBlock.hover({ position: { x: 36, y: 45 } });
  await expect(shortToolbar).toBeVisible();

  await scrollUnderHeader(page, shortRow, 7);
  await shortBlock.hover({ position: { x: 36, y: 45 } });
  await expect(shortToolbar).toHaveCount(1);
  // The pill can move or hide, but either way the code actions must take a click.
  await wrap.click({ timeout: 5_000 });
  await expect(wrap).toHaveAttribute('aria-pressed', 'false');
  await copy.click({ timeout: 5_000 });
  await expect(shortBlock.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();

  // A closed Mermaid failure leaves no room for the pill below its controls.
  const diagramRow = page.locator(`[data-message-id="${diagramId}"]`).first();
  const disclosure = diagramRow.getByRole('button', { name: 'Diagram unavailable', exact: true });
  const ask = diagramRow.getByRole('button', { name: 'Ask to fix', exact: true });
  await expect(ask).toBeVisible({ timeout: 60_000 });
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  // Position the action itself in the sticky pill's path, even below a sender line.
  const actionCenter = await ask.evaluate((button) => {
    const box = button.getBoundingClientRect();
    return (
      box.top +
      box.height / 2 -
      button.closest('[data-message-reading-row]')!.getBoundingClientRect().top
    );
  });
  const covered = await scrollUnderHeader(page, diagramRow, actionCenter - 20);
  const toggle = await disclosure.boundingBox();
  if (!toggle) throw new Error('The Mermaid disclosure has no box');
  // Enter the row from the left so the pill mounts before the pointer reaches Ask to fix.
  await page.mouse.move(toggle.x + 24, covered + 20);
  await expect(diagramRow.locator('[data-message-toolbar]')).toBeAttached();
  await twoFrames(page);
  const reachable = await ask.evaluate((button) => {
    const { left, top, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  });
  expect(reachable).toBe(true);
  await ask.click({ timeout: 5_000 });
  await diagramRow.getByRole('button', { name: 'Undo', exact: true }).click({ timeout: 2_000 });
  await expect(ask).toBeVisible();
});
