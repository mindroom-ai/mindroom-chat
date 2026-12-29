import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { seedRoomOverviewState, sendRoomMessage, type MatrixSession } from '../helpers/matrix';

const FILENAME = 'release-notes.md';
const LARGE_FILENAME = 'design-guide.markdown';
const BLOCKED_URL = 'https://docs.example.org/guide';
const SOURCE = [
  '# Release notes',
  '',
  '| Feature | Status |',
  '| --- | --- |',
  '| Exports | Ready |',
  '',
  '```js',
  'const ready = true;',
  '```',
  '',
  '[Read the guide](https://example.org/guide)',
  '',
  `[${BLOCKED_URL}](./offline-guide.md)`,
  '',
  '[![Download guide](https://example.org/preview-cover.png)](https://example.org/badge)',
  '![Relative cover](./preview-cover.png)',
  '![Matrix cover](mxc://example.org/preview-cover.png)',
  '',
  'Use clear labels and consistent spacing.\n'.repeat(100),
].join('\n');
const LARGE_SOURCE = `# Design guide\n\n${'Use clear labels and consistent spacing.\n'.repeat(5_500)}`;

async function sendMarkdown(
  writer: MatrixSession,
  roomId: string,
  name: string,
  bytes: Buffer<ArrayBuffer>
) {
  const mimeType = 'text/markdown';
  const response = await fetch(`${HOMESERVER}/_matrix/media/v3/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${writer.accessToken}`, 'Content-Type': mimeType },
    body: bytes,
  });
  expect(response.ok, `uploading ${name}`).toBe(true);
  const { content_uri: url } = (await response.json()) as { content_uri: string };
  await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
    msgtype: 'm.file',
    body: name,
    url,
    info: { mimetype: mimeType, size: bytes.length },
  });
}

test('opens Markdown attachments with rendered and raw modes, copy and byte-exact download', async ({
  page,
  context,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(120_000);
  const writer = await registerDisposableUser(`markdown_${randomUUID()}`, 'markdown-viewer-test');
  const roomId = await createRoom(HOMESERVER, writer.accessToken, { name: 'Release planning' });
  const original = Buffer.from(`\uFEFF${SOURCE}`);
  await sendMarkdown(writer, roomId, FILENAME, original);
  await sendMarkdown(writer, roomId, LARGE_FILENAME, Buffer.from(LARGE_SOURCE));
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await seedSettings(page, { mediaAutoLoad: false });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...writer });
  await seedRoomOverviewState({ page, roomId, userId: writer.userId, viewMode: 'threaded' });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);

  const blockedMedia: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (
      url.pathname.endsWith('/preview-cover.png') ||
      url.searchParams.get('url') === 'https://example.org/favicon.ico'
    ) {
      blockedMedia.push(request.url());
    }
  });
  const open = (name: string) => page.getByRole('button', { name: `Open ${name}`, exact: true });
  await expect(open(FILENAME)).toBeVisible({ timeout: 30_000 });
  await open(FILENAME).click();
  const viewer = page.getByRole('dialog', { name: FILENAME, exact: true });
  await expect.poll(() => viewer.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  const rendered = viewer.getByRole('tab', { name: 'Rendered' });
  const raw = viewer.getByRole('tab', { name: 'Raw' });
  const heading = viewer.getByRole('heading', { name: 'Release notes' });
  await expect(rendered).toHaveAttribute('aria-selected', 'true');
  await expect(heading).toBeVisible();
  await expect(viewer.getByRole('cell', { name: 'Ready' })).toBeVisible();
  await expect(viewer.locator('pre code')).toHaveText('const ready = true;');
  const link = viewer.getByRole('link', { name: 'Read the guide' });
  await expect(link).toHaveAttribute('href', 'https://example.org/guide');
  await expect(link).toHaveAttribute('rel', /noopener/);
  await expect(viewer.getByText(BLOCKED_URL, { exact: true })).toBeVisible();
  await expect(viewer.getByRole('link', { name: BLOCKED_URL, exact: true })).toHaveCount(0);
  await expect(viewer.getByRole('link', { name: 'Download guide' })).toBeVisible();
  await expect(viewer.locator('img')).toHaveCount(0);

  await test.step('scrolls the focused tabpanel by keyboard in both modes', async () => {
    const panel = viewer.getByRole('tabpanel');
    const scrollTop = () => panel.evaluate((el) => el.scrollTop);
    for (const mode of [rendered, raw]) {
      await mode.click();
      await page.keyboard.press('Tab');
      await expect(panel).toBeFocused();
      await expect(panel).toHaveCSS('outline-style', 'solid');
      await expect(panel).toHaveCSS('outline-offset', /^-/);
      await page.keyboard.press('Home');
      await expect.poll(scrollTop).toBe(0);
      if (mode === rendered) {
        // Let Rendered's native PageDown finish before sending Home in Raw.
        await panel.evaluate((el) => {
          el.addEventListener('scrollend', () => el.setAttribute('data-scroll-settled', 'true'), {
            once: true,
          });
        });
      }
      await page.keyboard.press('PageDown');
      await expect.poll(scrollTop).toBeGreaterThan(0);
      if (mode === rendered) {
        await expect(panel).toHaveAttribute('data-scroll-settled', 'true');
        await panel.evaluate((el) => el.removeAttribute('data-scroll-settled'));
      }
    }
  });

  await expect(raw).toHaveAttribute('aria-selected', 'true');
  await expect(heading).toHaveCount(0);
  expect(await viewer.locator('pre code').textContent()).toBe(SOURCE);
  await rendered.click();
  await expect(heading).toBeVisible();
  await viewer.getByRole('button', { name: 'Copy All' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(SOURCE);

  const saved = page.waitForEvent('download');
  await viewer.getByRole('button', { name: 'Download', exact: true }).click();
  const download = await saved;
  expect(download.suggestedFilename()).toBe(FILENAME);
  expect(await readFile(await download.path())).toEqual(original);
  expect(blockedMedia).toEqual([]);
  await rendered.press('Escape');
  await expect(viewer).toBeHidden();
  await expect(open(FILENAME)).toBeFocused();

  await open(LARGE_FILENAME).click();
  const large = page.getByRole('dialog', { name: LARGE_FILENAME, exact: true });
  await expect(large.getByRole('tab', { name: 'Rendered' })).toBeDisabled();
  await expect(large.getByRole('tab', { name: 'Raw', selected: true })).toBeVisible();
  await expect(large.getByText(/too large for a formatted preview/)).toBeVisible();
  expect(await large.locator('pre code').textContent()).toBe(LARGE_SOURCE);
  await expect(large.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();
});
