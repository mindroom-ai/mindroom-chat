import { expect, test, type Locator, type Page } from '@playwright/test';
import { DISPOSABLE_HOMESERVER as HOMESERVER } from '../helpers/disposableAccounts';
import { matrixFetch, sendRoomMessage } from '../helpers/matrix';
import { openRoomPins } from '../helpers/roomMenu';
import { closePanel, openPanelRoom, panelLocator, type PanelRoom } from '../helpers/sidePanels';

// An inline canvas (`inline: true` on the request) shows its page in the thread, in a frame that
// fits the page's height as the page changes, and leaves the side panel closed until the user opens
// it. The room's homeserver may open canvases by itself, so a panel that stays closed is the inline
// flag's doing.
test.describe.configure({ timeout: 240_000 });
test.use({ viewport: { width: 1280, height: 900 }, video: 'off' });
test.afterEach(async ({ context }) => {
  await context.unrouteAll({ behavior: 'ignoreErrors' });
});

const sendInlineCanvas = (
  room: PanelRoom,
  title: string,
  html: string,
  presentation: { raw?: true; width?: number } = {}
) =>
  sendRoomMessage(HOMESERVER, room.agent.accessToken, room.roomId, {
    msgtype: 'm.notice',
    body: `Interactive panel: ${title}. Open it in MindRoom Chat to respond.`,
    'm.relates_to': { rel_type: 'm.thread', event_id: room.rootId },
    'io.mindroom.ui_action': {
      version: 1,
      action: 'show_canvas',
      requester_id: room.viewer.userId,
      agent_user_id: room.agent.userId,
      room_id: room.roomId,
      thread_id: room.rootId,
      inline: true,
      canvas: { title, html, ...presentation },
    },
  });

const frameHeight = (page: Page, title: string) => async () =>
  (await page.locator(`iframe[title="${title}"]`).boundingBox())?.height ?? 0;

const noteInput = (host: Locator) =>
  host.frameLocator('iframe').frameLocator('iframe').getByRole('textbox', { name: 'Note' });

test('a themed canvas flows flush with the reply and opens by keyboard', async ({
  context,
  page,
}) => {
  const room = await openPanelRoom(context, page);
  const reply = 'Here is the mockup.';
  const title = 'لوحة التخطيط deploy.yaml للإطلاق';
  await sendRoomMessage(HOMESERVER, room.agent.accessToken, room.roomId, {
    msgtype: 'm.text',
    body: reply,
    'm.relates_to': { rel_type: 'm.thread', event_id: room.rootId },
  });
  await sendInlineCanvas(
    room,
    title,
    `<div style="height:400px;border:1px solid var(--mr-border)">Flow mockup body
      <input id="editor" aria-label="Editor">
    </div><script>
      document.getElementById('editor').addEventListener('keydown', (event) => {
        if (event.key === 'Tab') event.preventDefault();
      });
    </script>`
  );
  const canvas = page.getByRole('group', { name: title, exact: true });
  const frame = canvas.locator('iframe');
  await expect(frame).toBeVisible({ timeout: 60_000 });
  await expect(frame).toHaveAttribute('title', title);
  await expect(canvas.locator('[data-canvas-notice-title]')).toHaveCount(0);
  await expect(canvas).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(canvas).toHaveCSS('border-top-width', '0px');
  await expect(canvas).toHaveCSS('margin-block-start', '0px');
  // 400px of content and its own 1px border, without Chat adding a gutter or header.
  await expect.poll(frameHeight(page, title), { timeout: 20_000 }).toBe(402);
  const content = frame.contentFrame().frameLocator('iframe').getByText('Flow mockup body');
  const bounds = (await content.boundingBox())!;
  const groupBounds = (await canvas.boundingBox())!;
  const replyBounds = (await page.getByText(reply, { exact: true }).boundingBox())!;
  expect(bounds.x).toBeCloseTo(replyBounds.x, 0);
  expect(bounds.y).toBeCloseTo(groupBounds.y, 0);
  expect(replyBounds.y + replyBounds.height).toBeLessThanOrEqual(bounds.y);

  const panel = panelLocator(page, 'canvas');
  await expect(panel).toHaveCount(0);
  const info = canvas.getByRole('button', { name: /^Interactive panel from / });
  const open = canvas.getByRole('button', { name: 'Open canvas', exact: true });
  const tip = page.getByRole('tooltip');
  for (const button of [info, open])
    expect((await button.boundingBox())!.y).toBeGreaterThanOrEqual(bounds.y + bounds.height);
  await info.hover();
  await expect(tip).toContainText('It cannot access your account');
  await page.keyboard.press('Escape');
  await expect(tip).toBeHidden();
  const row = page.locator('[data-message-reading-row]').filter({ has: canvas });
  const sender = row.locator('button[data-user-id]');
  const start = (await sender.isVisible()) ? sender : row;
  await start.focus();
  await expect(start).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(info).toBeFocused();
  await expect(tip).toContainText('what you enter here may leave this page');
  await page.keyboard.press('Tab');
  await expect(open).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(canvas.getByRole('status')).toHaveText('Shown in the panel');
  await expect(frame).toHaveCount(0);
  await expect(open).toBeFocused();
});

test('a pinned inline canvas shows its notice without running a second page', async ({
  context,
  page,
}) => {
  const room = await openPanelRoom(context, page);
  const title = 'Pinned planning canvas';
  const eventId = await sendInlineCanvas(room, title, '<input id="note" aria-label="Note">', {
    raw: true,
  });
  const row = page.locator(`[data-message-id="${eventId}"]`);
  const inline = row.locator('[data-inline-canvas]');
  await expect(noteInput(inline)).toBeVisible({ timeout: 60_000 });
  await noteInput(inline).fill('Draft in the timeline');

  // Right-click the message gutter, outside the canvas's iframe.
  await row.click({ button: 'right', position: { x: 8, y: 8 } });
  await page.getByRole('menuitem', { name: 'Pin Message', exact: true }).click();
  await openRoomPins(page);
  const pin = page
    .getByRole('dialog', { name: 'Pinned Messages', exact: true })
    .locator(`[data-pinned-event-id="${eventId}"]`);
  await expect(pin.getByText(title, { exact: true })).toBeVisible();
  await expect(pin.locator('[data-inline-canvas], iframe')).toHaveCount(0);
  await expect(noteInput(inline)).toHaveValue('Draft in the timeline');

  await pin.getByRole('button', { name: 'Open canvas', exact: true }).click();
  await expect(noteInput(panelLocator(page, 'canvas'))).toHaveValue('Draft in the timeline');
  await expect(inline.locator('iframe')).toHaveCount(0);
});

test('closing the desktop panel returns its latest input to the only running canvas', async ({
  context,
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const room = await openPanelRoom(context, page);
  const title = 'Desktop canvas handoff';
  const channel = 'inline-canvas-handoff';
  const report = await page.evaluateHandle((channel) => {
    const live = new WeakSet<Window>();
    const counts = { inline: 0, panel: 0, overlap: false };
    const child = (selector: string) =>
      document.querySelector<HTMLIFrameElement>(selector)?.contentWindow?.frames[0];
    addEventListener('message', (event) => {
      if (event.origin !== 'null' || event.data !== channel) return;
      const inline = child('[data-inline-canvas] iframe');
      const panel = child('[data-testid="resizable-canvas-panel"] iframe');
      if (inline && event.source === inline && !live.has(inline)) {
        live.add(inline);
        counts.inline++;
      }
      if (panel && event.source === panel && !live.has(panel)) {
        live.add(panel);
        counts.panel++;
      }
      // A sandboxed child must have executed script while both browsing contexts were attached.
      if (inline && panel && live.has(inline) && live.has(panel)) counts.overlap = true;
    });
    return counts;
  }, channel);
  await sendInlineCanvas(
    room,
    title,
    `<input id="note" aria-label="Note"><script>
      const report = () => window.top.postMessage('${channel}', '*');
      report();
      setInterval(report, 10);
    </script>`
  );
  const canvas = page.getByRole('group', { name: title, exact: true });
  const panel = panelLocator(page, 'canvas');
  await expect.poll(() => report.evaluate((counts) => counts.inline)).toBe(1);
  await noteInput(canvas).fill('Earlier inline value');
  await canvas.getByRole('button', { name: 'Open canvas', exact: true }).click();
  await expect.poll(() => report.evaluate((counts) => counts.panel)).toBe(1);
  await expect(panel.and(page.locator('[data-panel-motion]'))).toHaveCount(0);
  await expect(noteInput(panel)).toHaveValue('Earlier inline value');
  await noteInput(panel).fill('Latest panel value');
  await closePanel(page, 'canvas');
  await expect(noteInput(canvas)).toHaveValue('Latest panel value');
  await expect.poll(() => report.evaluate((counts) => counts.inline)).toBe(2);
  expect(await report.evaluate((counts) => counts.overlap)).toBe(false);
});

test('switching the desktop canvas preserves the previous panel input', async ({
  context,
  page,
}) => {
  const room = await openPanelRoom(context, page);
  const html = '<input id="note" aria-label="Note">';
  await sendInlineCanvas(room, 'First canvas', html);
  await sendInlineCanvas(room, 'Second canvas', html);
  const first = page.getByRole('group', { name: 'First canvas', exact: true });
  const second = page.getByRole('group', { name: 'Second canvas', exact: true });
  const panel = panelLocator(page, 'canvas');
  const open = (canvas: Locator) =>
    canvas.getByRole('button', { name: 'Open canvas', exact: true });
  await noteInput(first).fill('Earlier inline value');
  await open(first).click();
  await expect(noteInput(panel)).toHaveValue('Earlier inline value');
  await expect(open(second)).toBeVisible();
  await expect(panel.and(page.locator('[data-panel-motion]'))).toHaveCount(0);
  await noteInput(panel).fill('Latest before switching');
  await open(second).click();
  await expect(panel.getByText('Second canvas', { exact: true })).toBeVisible();
  await expect(noteInput(first)).toHaveValue('Latest before switching');
  await expect(noteInput(panel)).toHaveValue('');
});

test.describe('on touch', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('shows the whole Matrix ID for a copied canvas agent name on a phone', async ({
    context,
    page,
  }) => {
    const room = await openPanelRoom(context, page);
    const name = `مساعد ${'Planning'.repeat(11)}`;
    await Promise.all(
      [room.agent, room.viewer].map(({ userId, accessToken }) =>
        matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(userId)}/displayname`, {
          method: 'PUT',
          accessToken,
          body: JSON.stringify({ displayname: name }),
        })
      )
    );
    const title = 'Project notes';
    await sendInlineCanvas(room, title, '<p>Track the milestones</p>');
    const canvas = page.getByRole('group', { name: title, exact: true });
    const info = canvas.getByRole('button', { name: /^Interactive panel from / });
    const open = canvas.getByRole('button', { name: 'Open canvas', exact: true });
    await expect(info).toContainText(name);
    await expect.poll(() => info.getAttribute('aria-label')).toContain(room.agent.userId);
    await open.scrollIntoViewIfNeeded();
    expect(
      await info.evaluate((button, id) => {
        const label = button.querySelector('bdi')?.parentElement;
        const suffix = [...(label?.childNodes ?? [])].find(
          (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.includes(id)
        );
        const offset = suffix?.textContent?.indexOf(id) ?? -1;
        if (!label || !suffix || offset < 0) return false;
        const bounds = label.getBoundingClientRect();
        const range = document.createRange();
        range.setStart(suffix, offset);
        range.setEnd(suffix, offset + id.length);
        const fragments = [...range.getClientRects()];
        return (
          fragments.length > 0 &&
          fragments.every(
            (rect) =>
              rect.width > 0 &&
              rect.left >= Math.max(bounds.left, 0) - 1 &&
              rect.right <= Math.min(bounds.right, document.documentElement.clientWidth) + 1 &&
              rect.top >= bounds.top - 1 &&
              rect.bottom <= bounds.bottom + 1
          )
        );
      }, room.agent.userId)
    ).toBe(true);
    expect(await canvas.evaluate((box) => box.scrollWidth <= box.clientWidth + 1)).toBe(true);
    await expect(open).toBeInViewport({ ratio: 1 });
    await open.tap();
    await expect(panelLocator(page, 'canvas')).toBeVisible();
  });

  test('the canvas disclosure dismisses on input tap and panel close restores the page @webkit', async ({
    context,
    page,
  }) => {
    const room = await openPanelRoom(context, page);
    const title = 'Field notes';
    await sendInlineCanvas(
      room,
      title,
      `<p style="height:60px;margin:12px 0 20px;display:flex;align-items:end"><input id="note" aria-label="Note"></p>`
    );
    const canvas = page.getByRole('group', { name: title, exact: true });
    const frame = canvas.locator('iframe');
    const input = noteInput(canvas);
    // The first and last child margins still fit inside the body without padding to contain them.
    await expect.poll(frameHeight(page, title), { timeout: 30_000 }).toBe(92);
    const info = canvas.getByRole('button', { name: /^Interactive panel from / });
    const open = canvas.getByRole('button', { name: 'Open canvas', exact: true });
    const tip = page.getByRole('tooltip');
    for (const button of [info, open])
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await info.tap();
    await expect(tip).toContainText('what you enter here may leave this page');
    await expect(info).toHaveAttribute('aria-describedby');
    await input.tap();
    await expect(input).toBeFocused();
    await page.keyboard.type('Remember this');
    await expect(input).toHaveValue('Remember this');
    await expect(input).toBeFocused();
    await expect(tip).toBeHidden();
    await expect(info).not.toHaveAttribute('aria-describedby');
    await open.tap();
    const panel = panelLocator(page, 'canvas');
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expect(frame).toHaveCount(0);
    await expect(noteInput(panel)).toHaveValue('Remember this');
    await panel.getByRole('button', { name: 'Close canvas', exact: true }).tap();
    await expect(input).toHaveValue('Remember this');
  });
});

test('an inline canvas follows absolutely positioned content as it grows, shrinks, and disappears', async ({
  context,
  page,
}) => {
  const room = await openPanelRoom(context, page);
  await sendInlineCanvas(
    room,
    'Positioned mockup',
    `<style>@layer { :where(body.revealed) { display: block } }</style>
    <div id="box" style="position:absolute;top:0;left:0;right:0;height:400px;transition:height 0.3s linear">
      <button id="toggle" onclick="box.style.height = box.style.height === '700px' ? '250px' : '700px'">Resize</button>
      <button onclick="box.hidden = true">Hide content</button>
      <button onclick="document.body.hidden = true">Hide page</button>
    </div>`
  );
  await expect(page.locator('iframe[title="Positioned mockup"]')).toBeVisible({ timeout: 60_000 });
  const height = frameHeight(page, 'Positioned mockup');
  // Out-of-flow content keeps its height once the frame has made room for it, and the frame
  // follows its height to the end of each transition.
  await expect.poll(height, { timeout: 20_000 }).toBe(400);
  await page.waitForTimeout(1_000);
  expect(await height()).toBe(400);

  const inner = page.frameLocator('iframe[title="Positioned mockup"]').frameLocator('iframe');
  const toggle = inner.getByRole('button', { name: 'Resize' });
  await toggle.click();
  await expect.poll(height, { timeout: 10_000 }).toBe(700);
  await toggle.click();
  await expect.poll(height, { timeout: 10_000 }).toBe(250);
  const hidePage = inner.getByText('Hide page', { exact: true });
  await hidePage.focus();
  await expect(hidePage).toBeFocused();
  await hidePage.press('Enter');
  await expect(inner.locator('#box')).toBeHidden();
  await expect(hidePage).not.toBeFocused();
  await expect.poll(height, { timeout: 10_000 }).toBe(80);
  const body = inner.locator('body');
  await body.evaluate((body) => {
    body.classList.add('revealed');
    body.removeAttribute('hidden');
  });
  await expect(body).toHaveCSS('display', 'block');
  await expect(toggle).toBeVisible();
  await expect.poll(height, { timeout: 10_000 }).toBe(250);
  await inner.getByRole('button', { name: 'Hide content' }).click();
  await expect(inner.locator('#box')).toBeHidden();
  await expect.poll(height, { timeout: 10_000 }).toBe(80);
});

// A website preview (raw, or with its own width) is laid out in a 16:10 browser window, 568 to 1080
// page pixels tall, shrunk with the page: its box shows as much of the window as the page fills (the
// whole window unless `fill` says less), and the rest scrolls inside it.
const expectWindow = async (
  page: Page,
  title: string,
  { width = 0, scrolls = true, fill = (windowHeight: number) => windowHeight } = {}
) => {
  const frame = page.locator(`iframe[title="${title}"]`);
  await expect(frame).toBeVisible({ timeout: 60_000 });
  const column = await frame.evaluate((element) => element.parentElement!.clientWidth);
  // The column is narrower than a page with its own width, so the page really is shrunk.
  if (width) expect(column).toBeLessThan(width);
  const scale = width ? column / width : 1;
  const windowHeight = Math.min(1080, Math.max(568, Math.round(((width || column) * 10) / 16)));
  expect((await frame.boundingBox())?.height).toBeCloseTo(windowHeight * scale, 0);
  const expected = fill(windowHeight) * scale;
  const shown = async () => (await frame.locator('xpath=..').boundingBox())?.height ?? 0;
  await expect.poll(shown, { timeout: 20_000 }).toBeCloseTo(expected, 0);
  await page.waitForTimeout(1_500);
  expect(await shown()).toBeCloseTo(expected, 0);
  const inner = page.frameLocator(`iframe[title="${title}"]`).frameLocator('iframe');
  expect(
    await inner
      .locator('body')
      .evaluate(() => document.scrollingElement!.scrollHeight > window.innerHeight)
  ).toBe(scrolls);
};

// A fitted page shows as tall as the page, which does not scroll.
const expectFitted = async (page: Page, title: string) => {
  const frame = page.locator(`iframe[title="${title}"]`).locator('xpath=..');
  const inner = page.frameLocator(`iframe[title="${title}"]`).frameLocator('iframe');
  const pageHeight = () =>
    inner
      .locator('body')
      .evaluate(() => Math.ceil(document.documentElement.getBoundingClientRect().height));
  await expect
    .poll(async () => (await frame.boundingBox())?.height ?? 0, { timeout: 20_000 })
    .toBeCloseTo(await pageHeight(), 0);
  expect(
    await inner
      .locator('body')
      .evaluate(() => document.scrollingElement!.scrollHeight <= window.innerHeight)
  ).toBe(true);
};

test('a website preview sized by its viewport stops at a browser window and scrolls inside it', async ({
  context,
  page,
}) => {
  const room = await openPanelRoom(context, page);
  const hero =
    '<header style="height:60px">Header</header><section style="height:100vh">Hero</section>' +
    '<footer style="height:40px">Footer</footer>';
  // Two 100vh sections grow twice as fast as their frame.
  const heroes =
    '<section style="height:100vh">One</section><section style="height:100vh">Two</section>' +
    '<footer style="height:40px">Footer</footer>';
  // An animation elsewhere on the page changes nothing about its window.
  const animated =
    '<style>@keyframes pulse{50%{opacity:.4}}h1{animation:pulse 1s infinite}</style>' +
    '<header><h1>Brand</h1></header><section style="height:100vh">Hero</section><footer>Footer</footer>';
  // Each is checked as the newest message: a window as tall as these scrolls the earlier ones out
  // of the timeline, which then lets them go.
  await sendInlineCanvas(room, 'Hero page', hero, { raw: true });
  await expectWindow(page, 'Hero page');
  await sendInlineCanvas(room, 'Hero site', hero, { raw: true, width: 1440 });
  await expectWindow(page, 'Hero site', { width: 1440 });
  await sendInlineCanvas(room, 'Two heroes', heroes, { raw: true });
  await expectWindow(page, 'Two heroes');
  await sendInlineCanvas(room, 'Animated hero', animated, { raw: true });
  await expectWindow(page, 'Animated hero');
  // Exactly 100vh fills the window and has nothing to scroll.
  await sendInlineCanvas(
    room,
    'Exact viewport',
    '<style>body{margin:0}</style><div style="height:100vh">Exact</div>',
    { raw: true }
  );
  await expectWindow(page, 'Exact viewport', { scrolls: false });
});

test('a website preview with sections of part of its viewport keeps its height', async ({
  context,
  page,
}) => {
  const room = await openPanelRoom(context, page);
  // An 80vh hero and a footer: 720 + 100 + the 8px margins in a 900px desktop window.
  await sendInlineCanvas(
    room,
    'Partial hero',
    '<section style="min-height:80vh">Hero</section><footer style="height:100px">Footer</footer>',
    { raw: true, width: 1440 }
  );
  // Half the window, with no margin: exactly half of it shows.
  await sendInlineCanvas(
    room,
    'Half viewport',
    '<style>body{margin:0}</style><div style="height:50vh">Half</div>',
    { raw: true }
  );
  await expectWindow(page, 'Partial hero', { width: 1440, scrolls: false, fill: () => 836 });
  await expectWindow(page, 'Half viewport', {
    scrolls: false,
    fill: (windowHeight) => Math.ceil(windowHeight / 2),
  });
});

test('pages that grow by themselves are fitted: a preview below its window, a themed page past it', async ({
  context,
  page,
}) => {
  const room = await openPanelRoom(context, page);
  // An accordion opening through a max-height transition, then a box growing with an ease transition.
  const accordion = (answer: number) =>
    `<style>.a{overflow:hidden;max-height:0;transition:max-height 1s linear}.a.o{max-height:1000px}
      #g{height:40px;transition:height .8s ease}</style>
    <p>FAQ</p><div class="a" id="a"><div style="height:${answer}px">Answer</div></div><div id="g"></div>
    <script>setTimeout(() => a.classList.add('o'), 200); setTimeout(() => { g.style.height = '100px'; }, 1500);</script>`;
  await sendInlineCanvas(room, 'Preview accordion', accordion(300), { raw: true });
  await sendInlineCanvas(room, 'Themed accordion', accordion(1200));
  const themed = page.locator('iframe[title="Themed accordion"]');
  await expect(themed).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(async () => (await themed.boundingBox())?.height ?? 0, { timeout: 20_000 })
    .toBeGreaterThan(1080);
  await page.waitForTimeout(1_500);
  await expectFitted(page, 'Preview accordion');
  expect(
    (await page.locator('iframe[title="Preview accordion"]').locator('xpath=..').boundingBox())
      ?.height
  ).toBeLessThan(568);
  await expectFitted(page, 'Themed accordion');
});

// One pixel PNG for the remote image.
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

test('a raw page renders at its own width, shrunk to the column, with remote assets', async ({
  context,
  page,
}) => {
  await context.route('https://assets.example.test/**', (route) =>
    route.fulfill({ contentType: 'image/png', body: PIXEL })
  );
  const room = await openPanelRoom(context, page, { canvas: { remoteAssets: true } });
  await sendInlineCanvas(
    room,
    'Site preview',
    `<div id="hero" style="height:600px"><span id="width"></span>
      <img id="remote" src="https://assets.example.test/dot.png" width="40" height="40"></div>
     <script>document.getElementById('width').textContent = String(innerWidth);</script>`,
    { raw: true, width: 1440 }
  );
  const frame = page.locator('iframe[title="Site preview"]');
  await expect(frame).toBeVisible({ timeout: 60_000 });
  const inner = page.frameLocator('iframe[title="Site preview"]').frameLocator('iframe');
  // The page lays out at 1440 CSS pixels, its desktop breakpoint, whatever the column's width.
  await expect(inner.locator('#width')).toHaveText('1440');
  // Raw: the browser's own 8px body margin and white page, nothing from Chat.
  expect(await inner.locator('body').evaluate((body) => getComputedStyle(body).marginTop)).toBe(
    '8px'
  );
  await expect
    .poll(() => inner.locator('#remote').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(1);
  // 600px of content plus the 8px margins, shown at the column's scale.
  const column = await frame.evaluate((element) => element.parentElement!.clientWidth);
  expect(column).toBeLessThan(1440);
  const scale = column / 1440;
  await expect
    .poll(async () => (await frame.locator('xpath=..').boundingBox())?.height ?? 0, {
      timeout: 20_000,
    })
    .toBeCloseTo(616 * scale, 0);
  expect((await frame.boundingBox())?.width).toBeCloseTo(1440 * scale, 0);
});

test('without the deployment switch, a remote asset stays blocked', async ({ context, page }) => {
  let requested = false;
  await context.route('https://assets.example.test/**', (route) => {
    requested = true;
    return route.fulfill({ contentType: 'image/png', body: PIXEL });
  });
  const room = await openPanelRoom(context, page);
  await sendInlineCanvas(
    room,
    'Blocked preview',
    '<img id="remote" src="https://assets.example.test/dot.png" width="40" height="40">',
    { raw: true }
  );
  const inner = page.frameLocator('iframe[title="Blocked preview"]').frameLocator('iframe');
  await expect(inner.locator('#remote')).toBeAttached({ timeout: 60_000 });
  await page.waitForTimeout(1_000);
  expect(
    await inner.locator('#remote').evaluate((image: HTMLImageElement) => image.naturalWidth)
  ).toBe(0);
  expect(requested).toBe(false);
});

test("a raw page follows the browser's color scheme, not Chat's theme, inline and in the panel", async ({
  browser,
}) => {
  // The browser prefers light while Chat shows its dark theme.
  const context = await browser.newContext({
    colorScheme: 'light',
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem(
      'settings',
      JSON.stringify({ useSystemTheme: false, themeId: 'dark-theme' })
    );
  });
  const room = await openPanelRoom(context, page);
  await sendInlineCanvas(
    room,
    'Scheme preview',
    `<p id="scheme"></p><script>
      document.getElementById('scheme').textContent =
        matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    </script>`,
    { raw: true }
  );
  const inline = page.frameLocator('iframe[title="Scheme preview"]').frameLocator('iframe');
  await expect(inline.locator('#scheme')).toHaveText('light', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Open canvas', exact: true }).last().click();
  const panel = page
    .locator('aside[aria-label="Canvas panel"] iframe')
    .contentFrame()
    .locator('iframe')
    .contentFrame();
  await expect(panel.locator('#scheme')).toHaveText('light', { timeout: 30_000 });
  await context.unrouteAll({ behavior: 'ignoreErrors' });
  await context.close();
});

const setPageZoom = (page: Page, pageZoom: number) =>
  page.evaluate((zoom) => {
    const stored = JSON.parse(localStorage.getItem('settings') ?? '{}') as Record<string, unknown>;
    localStorage.setItem('settings', JSON.stringify({ ...stored, pageZoom: zoom }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'settings' }));
  }, pageZoom);

test('inline and panel canvases follow pageZoom and keep Open canvas below the page', async ({
  context,
  page,
}) => {
  const room = await openPanelRoom(context, page);
  await sendInlineCanvas(
    room,
    'Zoom card',
    '<style>html,body{margin:0;padding:0}</style><div style="height:400px">Zoom card body</div>'
  );
  const frame = page.locator('iframe[title="Zoom card"]');
  await expect(frame).toBeVisible({ timeout: 60_000 });
  await expect.poll(frameHeight(page, 'Zoom card'), { timeout: 20_000 }).toBe(400);

  // Open canvas stays outside the iframe, where the app owns it.
  const openButton = page
    .getByRole('group', { name: 'Zoom card', exact: true })
    .getByRole('button', { name: 'Open canvas', exact: true });
  await expect(openButton).toBeVisible();
  const buttonBox = (await openButton.boundingBox())!;
  const initialFrameBox = (await frame.boundingBox())!;
  expect(buttonBox.y).toBeGreaterThanOrEqual(initialFrameBox.y + initialFrameBox.height);

  // At 50% page zoom the inline canvas scales visually to half height while filling the column.
  await setPageZoom(page, 50);
  await expect.poll(() => page.evaluate(() => document.documentElement.style.fontSize)).toBe('50%');
  await expect.poll(frameHeight(page, 'Zoom card'), { timeout: 20_000 }).toBeCloseTo(200, 0);
  const zoomedBoxHeight = (await frame.locator('xpath=..').boundingBox())?.height ?? 0;
  expect(zoomedBoxHeight).toBeCloseTo(200, 0);
  const columnWidth = await frame.evaluate((element) => element.parentElement!.clientWidth);
  const zoomedFrameWidth = (await frame.boundingBox())?.width ?? 0;
  expect(Math.abs(zoomedFrameWidth - columnWidth)).toBeLessThanOrEqual(2);

  // Opening the side panel scales the panel iframe at the same zoom and resets at 100%.
  await openButton.click();
  const panel = panelLocator(page, 'canvas');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  const panelFrame = panel.locator('iframe');
  await expect(panelFrame).toBeVisible({ timeout: 30_000 });
  const panelMetrics = await panelFrame.evaluate((element) => {
    const wrap = element.parentElement!;
    const frameRect = element.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    return {
      transform: getComputedStyle(element).transform,
      frameWidth: frameRect.width,
      frameHeight: frameRect.height,
      wrapWidth: wrapRect.width,
      wrapHeight: wrapRect.height,
      layoutRatioX: element.clientWidth / wrap.clientWidth,
      layoutRatioY: element.clientHeight / wrap.clientHeight,
    };
  });
  expect(panelMetrics.transform).toBe('matrix(0.5, 0, 0, 0.5, 0, 0)');
  expect(Math.abs(panelMetrics.frameWidth - panelMetrics.wrapWidth)).toBeLessThanOrEqual(2);
  expect(Math.abs(panelMetrics.frameHeight - panelMetrics.wrapHeight)).toBeLessThanOrEqual(2);
  expect(panelMetrics.layoutRatioX).toBeCloseTo(2, 1);
  expect(panelMetrics.layoutRatioY).toBeCloseTo(2, 1);

  await setPageZoom(page, 100);
  await expect
    .poll(() => panelFrame.evaluate((element) => getComputedStyle(element).transform))
    .toBe('none');
});
