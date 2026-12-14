import { randomUUID } from 'node:crypto';
import { expect, test, type Locator } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { seedRoomOverviewState, sendRoomMessage } from '../helpers/matrix';
import { textPdf } from '../helpers/pdf';

const HTML = 'example.html';
const MD = 'example.md';
const TXT = 'example.txt';
const PDF = 'example.pdf';
const HTML_SOURCE = '<h1>Example Web Page</h1><button>Preview control</button>';
const MD_SOURCE = '# Example Markdown\n\nA sample document.';
const TEXT_SOURCE = 'Example plain text';
const OTHER_ROOM = 'Example second room';

test.use({ viewport: { width: 1500, height: 900 } });

test('opens files in modals by default and docks independent, room-scoped tabs on request', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
  test.setTimeout(90_000);
  const reader = await registerDisposableUser(`dock_${randomUUID()}`, 'attachment-dock-test');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Example attachment room',
  });
  const otherId = await createRoom(HOMESERVER, reader.accessToken, { name: OTHER_ROOM });
  for (let i = 0; i < 60; i += 1) {
    await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Timeline item ${i + 1}\nA sample first line.\nA sample second line.`,
    });
  }
  for (const [name, mime, body] of [
    [HTML, 'text/html', Buffer.from(HTML_SOURCE)],
    [MD, 'text/markdown', Buffer.from(MD_SOURCE)],
    [TXT, 'text/plain', Buffer.from(TEXT_SOURCE)],
    [PDF, 'application/pdf', textPdf([['Example PDF']])],
  ] as const) {
    const media = await fetch(`${HOMESERVER}/_matrix/media/v3/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reader.accessToken}`, 'Content-Type': mime },
      body,
    });
    expect(media.ok).toBe(true);
    const { content_uri: url } = (await media.json()) as { content_uri: string };
    await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.file',
      body: name,
      url,
      info: { mimetype: mime, size: body.length },
    });
  }

  await seedSettings(page, { mediaAutoLoad: false, pageZoom: 150 });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'threaded' });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);

  const panel = page.getByTestId('resizable-attachments-panel');
  const open = (name: string) =>
    page.getByRole('button', { name: `Open ${name}`, exact: true, includeHidden: true });
  const dialog = (name: string) => page.getByRole('dialog', { name, exact: true });
  const dock = (viewer: Locator) =>
    viewer.getByRole('button', { name: 'Open in side panel', exact: true }).click();
  const tab = (name: string) =>
    panel.getByRole('tablist', { name: 'Attachments' }).getByRole('tab', { name, exact: true });
  const mode = (viewer: Locator, label: string) =>
    viewer.getByRole('tab', { name: label, exact: true });
  const inHtml = (viewer: Locator) =>
    viewer.frameLocator(`iframe[title="${HTML}"]`).frameLocator('iframe');
  const close = (name: string) => panel.getByRole('button', { name: `Close ${name}`, exact: true });

  await open(HTML).click();
  await expect(dialog(HTML)).toBeVisible();
  await expect(panel).toHaveCount(0);
  await inHtml(dialog(HTML)).getByRole('button', { name: 'Preview control' }).click();
  await page.keyboard.press('Escape');
  await expect(dialog(HTML)).toHaveCount(0);
  await expect(open(HTML)).toBeFocused();
  await open(HTML).click();
  await dock(dialog(HTML));
  await expect(dialog(HTML)).toHaveCount(0);
  await expect(tab(HTML)).toBeFocused();
  await inHtml(panel).getByRole('button', { name: 'Preview control' }).click();
  await page.keyboard.press('Escape');
  await expect(inHtml(panel).getByRole('heading', { name: 'Example Web Page' })).toBeVisible();
  await mode(panel, 'Raw').click();
  await expect(panel.locator('pre code')).toHaveText(HTML_SOURCE);

  await open(MD).click();
  await expect(dialog(MD).getByRole('heading', { name: 'Example Markdown' })).toBeVisible();
  await dock(dialog(MD));
  await expect(panel.getByRole('heading', { name: 'Example Markdown' })).toBeVisible();
  await open(TXT).click();
  await expect(dialog(TXT).locator('pre code')).toHaveText(TEXT_SOURCE);
  await dock(dialog(TXT));
  await expect(panel.locator('pre code')).toHaveText(TEXT_SOURCE);
  await expect(tab(TXT)).toHaveAttribute('aria-selected', 'true');

  await open(PDF).click();
  const pdfFrame = (viewer: Locator) => viewer.locator(`iframe[title="${PDF}"]`);
  await expect(pdfFrame(dialog(PDF))).toHaveAttribute('src', /^\/pdf-frame\.html#/);
  const modalPdfUrl = await pdfFrame(dialog(PDF)).getAttribute('src');
  await dock(dialog(PDF));
  await expect(pdfFrame(panel)).toHaveAttribute('src', /^\/pdf-frame\.html#/);
  expect(await pdfFrame(panel).getAttribute('src')).not.toBe(modalPdfUrl);
  await close(PDF).click();

  await test.step('keeps readable tabs and frame controls at the 200px minimum at 150% zoom', async () => {
    await expect(page.locator('html')).toHaveCSS('font-size', '24px');
    const splitter = panel.getByRole('separator');
    await splitter.press('Home');
    await expect(splitter).toHaveAttribute('aria-valuenow', '200');
    await expect(panel).toHaveCSS('width', '200px');
    const tablist = panel.getByRole('tablist', { name: 'Attachments' });
    await expect
      .poll(() => tablist.evaluate((list) => list.scrollWidth > list.clientWidth))
      .toBe(true);
    await tab(HTML).press('Home');
    await expect(tab(HTML)).toBeFocused();
    await expect(tab(HTML)).toBeInViewport({ ratio: 1 });
    await expect(close(HTML)).toBeInViewport({ ratio: 1 });
    const filenameWidth = await tab(HTML).evaluate((button) => {
      const { paddingInlineStart, paddingInlineEnd } = getComputedStyle(button);
      return button.clientWidth - parseFloat(paddingInlineStart) - parseFloat(paddingInlineEnd);
    });
    expect(filenameWidth).toBeGreaterThanOrEqual(48);
    const closeBox = await close(HTML).boundingBox();
    expect(closeBox?.width).toBeGreaterThanOrEqual(24);
    expect(closeBox?.height).toBeGreaterThanOrEqual(24);
    await tab(HTML).press('End');
    await expect(tab(TXT)).toBeFocused();
    await expect(tab(TXT)).toBeInViewport({ ratio: 1 });
    await expect(close(TXT)).toBeInViewport({ ratio: 1 });
    await tab(TXT).press('ArrowLeft');
    await expect(tab(MD)).toBeFocused();
    await expect(tab(MD)).toBeInViewport({ ratio: 1 });
    await expect(close(MD)).toBeInViewport({ ratio: 1 });
    for (const name of [
      'Pop out to modal',
      'Fill the room with Attachments',
      'Fold Attachments to the edge',
      'Close all attachments',
    ]) {
      await expect(panel.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
    }
    await splitter.press('Enter');
    await expect(splitter).toHaveAttribute('aria-valuenow', '560');
    await expect(panel).toHaveCSS('width', '560px');
    // Let the timeline's resize observer see the reset before scrolling.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        })
    );
  });

  // The original rows must really leave the DOM; visibility alone does not exercise ownership.
  const scrollTimeline = async (toEnd: boolean) => {
    const { x, y, scrollHeight } = await page.locator('[data-timeline-rows]').evaluate((rows) => {
      let scroller = rows.parentElement;
      while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY))
        scroller = scroller.parentElement;
      if (!scroller) throw new Error('Timeline scroll viewport not found');
      const { left, top, width, height } = scroller.getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2, scrollHeight: scroller.scrollHeight };
    });
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, toEnd ? scrollHeight : -scrollHeight);
  };
  await scrollTimeline(false);
  await expect(open(HTML)).toHaveCount(0);
  await tab(HTML).click();
  await expect(mode(panel, 'Raw')).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('pre code')).toHaveText(HTML_SOURCE);
  await tab(MD).click();
  await expect(mode(panel, 'Rendered')).toHaveAttribute('aria-selected', 'true');
  await tab(MD).press('Escape');
  await expect(panel.getByRole('heading', { name: 'Example Markdown' })).toBeVisible();

  await tab(HTML).click();
  await panel.getByRole('button', { name: 'Pop out to modal' }).press('Enter');
  const poppedOut = dialog(HTML);
  await expect(poppedOut).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(mode(poppedOut, 'Raw')).toHaveAttribute('aria-selected', 'true');
  await expect(poppedOut).toBeFocused();
  await expect(tab(MD)).toBeVisible();
  await expect(tab(TXT)).toBeVisible();
  await expect(tab(HTML)).toHaveCount(0);
  await mode(poppedOut, 'Rendered').click();
  await dock(poppedOut);
  await expect(poppedOut).toHaveCount(0);
  await expect(mode(panel, 'Rendered')).toHaveAttribute('aria-selected', 'true');

  await tab(HTML).press('Delete');
  await expect(tab(MD)).toBeFocused();
  await close(TXT).click({ button: 'middle' });
  await expect(tab(TXT)).toHaveCount(0);
  await expect(tab(MD)).toBeFocused();
  await tab(MD).click({ button: 'middle' });
  await expect(panel).toHaveCount(0);

  await scrollTimeline(true);
  await open(MD).click();
  await dock(dialog(MD));
  await expect(tab(MD)).toBeVisible();
  await page.getByRole('link', { name: OTHER_ROOM, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(otherId)));
  await expect(panel).toHaveCount(0);
  await page.getByRole('link', { name: 'Example attachment room', exact: true }).click();
  await expect(open(MD)).toBeVisible();
  await expect(panel).toHaveCount(0);
});
