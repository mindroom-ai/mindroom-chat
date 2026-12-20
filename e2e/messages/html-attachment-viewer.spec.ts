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

// Let Playwright hold the first attachment response instead of the service worker fetching it.
test.use({ serviceWorkers: 'block' });

const FILENAME = 'quarterly-report.html';
const MEDIUM_FILENAME = 'metrics-notes.htm';
const LARGE_FILENAME = 'metrics-archive.htm';
const ASSETS = 'https://assets.example.test';
const SOURCE = `<!doctype html>
<html lang="en">
<head>
  <title>Quarterly report</title>
  <style>
    body { background: #152238; color: white; }
    h1 { color: rgb(128, 216, 255); }
  </style>
  <script>document.documentElement.dataset.peerConnection = typeof RTCPeerConnection;</script>
</head>
<body>
  <h1>Project metrics</h1>
  <button id="toggle">Toggle details</button>
  <p id="details" hidden>Exports are ready.</p>
  <img id="cover" alt="Report cover" src="${ASSETS}/cover.png"
    onerror="this.dataset.status = 'blocked'">
  <p id="fetch-status"></p>
  <script>
    const details = document.getElementById('details');
    document.getElementById('toggle').onclick = () => { details.hidden = !details.hidden; };
    const status = document.getElementById('fetch-status');
    fetch('${ASSETS}/metrics.json').then(
      () => { status.textContent = 'Loaded'; },
      () => { status.textContent = 'Blocked'; }
    );
  </script>
  <!--
${'Project metrics fixture.\n'.repeat(80)}  -->
</body>
</html>`;
const MEDIUM_TITLE = 'Métriques de l’équipe';
const MEDIUM_SOURCE = `<h1>${MEDIUM_TITLE}</h1><!--${'x'.repeat(4 * 1024 * 1024)}-->`;

function metricsArchive() {
  // An uncompressed 24-bit BMP yields about 17 MB of embedded HTML, without a checked-in asset.
  const side = 2048;
  const bmp = Buffer.alloc(54 + side * side * 3, 0x88);
  bmp.fill(0, 0, 54);
  bmp.write('BM');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeUInt32LE(side, 18);
  bmp.writeUInt32LE(side, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  return Buffer.from(`<img alt="Archive scan" width="64" height="64" src="data:image/bmp;base64,${bmp.toString('base64')}">
<h1>Metrics archive</h1><button onclick="this.textContent='Archived'">Archive</button>`);
}

async function sendHtml(
  writer: MatrixSession,
  roomId: string,
  name: string,
  bytes: Buffer<ArrayBuffer>,
  mimeType = 'text/html'
) {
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
  return url;
}

test('opens sandboxed HTML attachments with external images and fetch blocked', async ({
  page,
  context,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(120_000);
  const writer = await registerDisposableUser(`html_${randomUUID()}`, 'html-viewer-test');
  const roomId = await createRoom(HOMESERVER, writer.accessToken, { name: 'Metrics planning' });
  const original = Buffer.from(`\uFEFF${SOURCE}`, 'utf16le');
  const report = await sendHtml(writer, roomId, FILENAME, original);
  await sendHtml(
    writer,
    roomId,
    MEDIUM_FILENAME,
    Buffer.from(MEDIUM_SOURCE),
    'text/html; charset=windows-1252'
  );
  const archive = metricsArchive();
  await sendHtml(writer, roomId, LARGE_FILENAME, archive);

  const downloadPath = `/download/${report.slice('mxc://'.length)}`;
  let releaseDownload!: () => void;
  const downloadGate = new Promise<void>((resolve) => {
    releaseDownload = resolve;
  });
  let downloadStarted = false;
  await page.route(
    (url) => url.pathname.endsWith(downloadPath),
    async (route) => {
      downloadStarted = true;
      await downloadGate;
      await route.continue();
    },
    { times: 1 }
  );

  const requests: string[] = [];
  await context.route(`${ASSETS}/**`, (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await seedSettings(page, { mediaAutoLoad: true });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...writer });
  await seedRoomOverviewState({ page, roomId, userId: writer.userId, viewMode: 'threaded' });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);

  const open = (name: string) => page.getByRole('button', { name: `Open ${name}`, exact: true });
  await expect(open(FILENAME)).toBeEnabled({ timeout: 30_000 });
  const actions = open(FILENAME).locator('..');
  await expect(actions.getByRole('button', { name: /^(Preview|Hide preview)$/ })).toHaveCount(0);
  await expect(page.locator('pre code')).toHaveCount(0);
  const viewer = page.getByRole('dialog', { name: FILENAME, exact: true });
  try {
    await open(FILENAME).press('Enter');
    await expect.poll(() => downloadStarted).toBe(true);
    await expect(open(FILENAME)).toBeDisabled();
    await expect(open(FILENAME)).not.toBeFocused();
    await expect(viewer).toBeHidden();
  } finally {
    releaseDownload();
  }

  const rendered = viewer.getByRole('tab', { name: 'Rendered' });
  const raw = viewer.getByRole('tab', { name: 'Raw' });
  const reload = viewer.getByRole('button', { name: 'Reload', exact: true });
  const panel = viewer.getByRole('tabpanel');
  const outer = viewer.locator(`iframe[title="${FILENAME}"]`);
  const inner = outer.contentFrame().locator('iframe');
  const document = inner.contentFrame();
  await expect(rendered).toHaveAttribute('aria-selected', 'true');
  await expect(document.getByRole('heading', { name: 'Project metrics' })).toHaveCSS(
    'color',
    'rgb(128, 216, 255)'
  );
  await expect(document.locator('body')).toHaveCSS('background-color', 'rgb(21, 34, 56)');
  await expect(inner).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
  await expect(panel).toHaveCSS('overflow', 'hidden');
  const bounds = (await panel.boundingBox())!;
  expect(bounds.height).toBeGreaterThan(300);
  for (const frame of [outer, inner]) {
    const frameBounds = (await frame.boundingBox())!;
    expect(frameBounds.width).toBeCloseTo(bounds.width, 0);
    expect(frameBounds.height).toBeCloseTo(bounds.height, 0);
  }
  await expect(document.getByRole('img', { name: 'Report cover' })).toHaveAttribute(
    'data-status',
    'blocked'
  );
  await expect(document.locator('#fetch-status')).toHaveText('Blocked');
  await expect(document.locator('html')).toHaveAttribute('data-peer-connection', 'undefined');

  const details = document.getByText('Exports are ready.');
  const toggle = document.getByRole('button', { name: 'Toggle details' });
  await expect(details).toBeHidden();
  await rendered.press('Tab');
  await expect(reload).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(details).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  await expect(open(FILENAME)).toBeFocused();

  await open(FILENAME).click();
  await expect(details).toBeHidden();
  await toggle.click();
  await expect(details).toBeVisible();
  await reload.click();
  await expect(document.getByRole('heading', { name: 'Project metrics' })).toBeVisible();
  await expect(details).toBeHidden();
  await expect(document.locator('#fetch-status')).toHaveText('Blocked');
  expect(requests).toEqual([]);

  await viewer.getByRole('button', { name: 'Copy All' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(SOURCE);
  await raw.click();
  await expect(raw).toHaveAttribute('aria-selected', 'true');
  await expect(outer).toHaveCount(0);
  await expect(viewer.locator('pre.language-html code')).toHaveJSProperty('textContent', SOURCE);
  await raw.press('Tab');
  await expect(panel).toBeFocused();
  await page.keyboard.press('PageDown');
  await expect.poll(() => panel.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await viewer.getByRole('button', { name: 'Copy All' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(SOURCE);

  const saved = page.waitForEvent('download');
  await viewer.getByRole('button', { name: 'Download', exact: true }).click();
  const download = await saved;
  expect(download.suggestedFilename()).toBe(FILENAME);
  expect(await readFile(await download.path())).toEqual(original);
  await raw.press('Escape');
  await expect(viewer).toBeHidden();
  await expect(open(FILENAME)).toBeFocused();

  await open(MEDIUM_FILENAME).click();
  const medium = page.getByRole('dialog', { name: MEDIUM_FILENAME, exact: true });
  const notes = medium.frameLocator('iframe').frameLocator('iframe');
  await expect(notes.getByRole('heading', { name: MEDIUM_TITLE })).toBeVisible();
  await medium.getByRole('tab', { name: 'Rendered' }).press('End');
  const mediumRaw = medium.getByRole('tab', { name: 'Raw', selected: true });
  await expect(mediumRaw).toBeFocused();
  await expect(medium.locator('iframe')).toHaveCount(0);
  await expect
    .poll(() => medium.locator('pre code').evaluate((el) => el.textContent?.length))
    .toBe(MEDIUM_SOURCE.length);
  await mediumRaw.press('Escape');
  await expect(open(MEDIUM_FILENAME)).toBeFocused();

  await open(LARGE_FILENAME).click();
  const large = page.getByRole('dialog', { name: LARGE_FILENAME, exact: true });
  const largeRendered = large.getByRole('tab', { name: 'Rendered', selected: true });
  await expect(large.getByRole('tab', { name: 'Raw' })).toBeDisabled();
  await expect(large.getByRole('button', { name: 'Copy All' })).toHaveCount(0);
  await expect(large.locator('pre code')).toHaveCount(0);
  const wrapper = large.locator(`iframe[title="${LARGE_FILENAME}"]`);
  expect((await wrapper.getAttribute('srcdoc'))?.length).toBeLessThan(8192);
  const article = wrapper.contentFrame().frameLocator('iframe');
  await expect(article.getByRole('heading', { name: 'Metrics archive' })).toBeVisible();
  await expect
    .poll(() =>
      article
        .getByRole('img', { name: 'Archive scan' })
        .evaluate((image) => (image as HTMLImageElement).naturalWidth)
    )
    .toBe(2048);
  await largeRendered.press('End');
  await expect(largeRendered).toBeFocused();
  await article.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(article.getByRole('button', { name: 'Archived', exact: true })).toBeVisible();
  const [largeDownload] = await Promise.all([
    page.waitForEvent('download'),
    large.getByRole('button', { name: 'Download', exact: true }).click(),
  ]);
  expect(largeDownload.suggestedFilename()).toBe(LARGE_FILENAME);
  expect((await readFile(await largeDownload.path())).equals(archive)).toBe(true);

  await large.getByRole('button', { name: 'Open in side panel', exact: true }).press('Enter');
  await expect(large).toHaveCount(0);
  const dock = page.getByTestId('resizable-attachments-panel');
  await expect(dock.getByRole('tab', { name: LARGE_FILENAME })).toBeFocused();
  await expect(dock.getByRole('tab', { name: 'Raw' })).toBeDisabled();
  await expect(dock.getByRole('button', { name: 'Copy All' })).toHaveCount(0);
  const dockedArticle = dock
    .frameLocator(`iframe[title="${LARGE_FILENAME}"]`)
    .frameLocator('iframe');
  await expect(dockedArticle.getByRole('button', { name: 'Archive', exact: true })).toBeVisible();
});
