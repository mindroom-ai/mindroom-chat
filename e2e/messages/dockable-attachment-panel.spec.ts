import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { fixtureZip, workbookParts } from '../../src/app/messages/viewers/zipFixture.test.shared';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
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

async function uploadFiles(
  accessToken: string,
  roomId: string,
  files: readonly (readonly [name: string, mime: string, body: Buffer<ArrayBuffer>])[]
) {
  for (const [name, mime, body] of files) {
    const media = await fetch(`${HOMESERVER}/_matrix/media/v3/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': mime },
      body,
    });
    expect(media.ok).toBe(true);
    const { content_uri: url } = (await media.json()) as { content_uri: string };
    await sendRoomMessage(HOMESERVER, accessToken, roomId, {
      msgtype: 'm.file',
      body: name,
      url,
      info: { mimetype: mime, size: body.length },
    });
  }
}

async function openAttachmentRoom(
  page: Page,
  roomId: string,
  reader: DisposableUser,
  mediaAutoLoad = false
) {
  await seedSettings(page, { mediaAutoLoad, pageZoom: mediaAutoLoad ? 100 : 150 });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'threaded' });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
}

test.use({ viewport: { width: 1500, height: 900 } });

test('opens files in modals by default and docks independent, conversation-scoped tabs on request', async ({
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
  await uploadFiles(reader.accessToken, roomId, [
    [HTML, 'text/html', Buffer.from(HTML_SOURCE)],
    [MD, 'text/markdown', Buffer.from(MD_SOURCE)],
    [TXT, 'text/plain', Buffer.from(TEXT_SOURCE)],
    [PDF, 'application/pdf', textPdf([['Example PDF']])],
  ]);
  await openAttachmentRoom(page, roomId, reader);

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
  await expect(tab(MD)).toBeVisible();
});

test('previews structured files and keeps the data table usable when docked, zoomed, and RTL', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
  test.setTimeout(90_000);
  const reader = await registerDisposableUser(`data_${randomUUID()}`, 'attachment-data-test');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, { name: 'Data attachments' });
  const csv = 'readings.csv';
  const json = 'record.json';
  const jsonl = 'records.ndjson';
  const xlsx = 'reports.xlsx';
  const book = fixtureZip(workbookParts, { deflate: true, descriptor: true });
  const headers = 'Reading,Speed,Temperature,Humidity,Pressure,"Observation\r\nNotes",Technician';
  const longObservation = 'Calibration stayed stable throughout the observation window. '
    .repeat(4)
    .trim();
  const rows = Array.from({ length: 1200 }, (_, i) => {
    const observation = i === 0 ? '"steady\r\n\r\nclear"' : i === 1 ? longObservation : 'steady';
    return `reading-${i + 1},${i},100,20,80,${observation},Operator`;
  });
  await uploadFiles(reader.accessToken, roomId, [
    [csv, 'text/csv', Buffer.from(`\ufeff${[headers, ...rows].join('\r\n')}`)],
    [json, 'application/json', Buffer.from('{"details":{"condition":"Nominal"}}')],
    [jsonl, 'application/x-ndjson', Buffer.from('{"sample":1}\nbroken\n{"sample":2}')],
    [xlsx, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', book],
  ]);
  await openAttachmentRoom(page, roomId, reader);

  const panel = page.getByTestId('resizable-attachments-panel');
  const open = async (name: string) => {
    await page
      .getByRole('button', { name: `Open ${name}`, exact: true, includeHidden: true })
      .click();
    const dialog = page.getByRole('dialog', { name, exact: true });
    await expect(dialog).toBeVisible();
    return dialog;
  };
  const dock = (viewer: Locator) =>
    viewer.getByRole('button', { name: 'Open in side panel', exact: true }).click();
  const close = (viewer: Locator) =>
    viewer.getByRole('button', { name: 'Close', exact: true }).click();

  const csvDialog = await open(csv);
  const modalTable = csvDialog.getByRole('table', { name: csv });
  await expect(modalTable.getByRole('cell', { name: 'reading-1', exact: true })).toBeVisible();
  await expect(modalTable.getByRole('columnheader', { name: 'Observation ↵ Notes' })).toBeVisible();
  await expect(modalTable.getByRole('cell', { name: 'steady ↵ ↵ clear' })).toBeVisible();
  const cell = modalTable
    .getByRole('cell')
    .filter({ has: page.getByText(longObservation, { exact: true }) });
  await page.mouse.move(0, 0);
  await cell.focus();
  await expect(cell).toBeFocused();
  const copy = cell.getByRole('button', { name: 'Copy value', exact: true });
  await expect(copy).toBeVisible();
  await expect(copy).toHaveCSS('background-color', /^rgb\(/);
  const filter = csvDialog.getByRole('searchbox', { name: 'Filter rows…' });
  await filter.fill('reading-1200');
  await expect(modalTable).toHaveAttribute('aria-rowcount', '2');
  await expect(modalTable.getByRole('cell', { name: 'reading-1200', exact: true })).toBeVisible();
  await filter.press('Escape');
  await expect(filter).toHaveValue('');
  await expect(modalTable).toHaveAttribute('aria-rowcount', '1201');
  await dock(csvDialog);
  await expect(csvDialog).toHaveCount(0);
  await panel.getByRole('separator').press('Home');
  await expect(panel).toHaveCSS('width', '200px');
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
  });
  await page.emulateMedia({ forcedColors: 'active' });
  const table = panel.getByRole('table', { name: csv });
  const head = table.getByRole('row').first();
  await expect(table.getByRole('row').nth(1)).toHaveCSS('height', '48px');
  await expect.poll(() => table.getByRole('row').count()).toBeLessThan(50);
  await expect(head).toHaveCSS('position', 'sticky');
  expect(
    await head.evaluate((el) => {
      const canvas = document.createElement('div');
      canvas.style.backgroundColor = 'Canvas';
      document.body.append(canvas);
      const match =
        getComputedStyle(el).backgroundColor === getComputedStyle(canvas).backgroundColor;
      canvas.remove();
      return match;
    })
  ).toBe(true);
  const viewport = table.locator('..');
  await expect.poll(() => viewport.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  const before = await head.evaluate((el) => el.getBoundingClientRect().top);
  await viewport.evaluate((el) => el.scrollTo({ top: 4800, left: -100 }));
  await expect.poll(() => viewport.evaluate((el) => el.scrollLeft)).toBeLessThan(0);
  await expect(table.getByText('reading-1', { exact: true })).toHaveCount(0);
  expect(await head.evaluate((el) => el.getBoundingClientRect().top)).toBeCloseTo(before, 0);

  await page.emulateMedia({ forcedColors: 'none' });
  await page.evaluate(() => {
    document.documentElement.dir = 'ltr';
  });
  await panel.getByRole('button', { name: `Close ${csv}`, exact: true }).click();
  const jsonDialog = await open(json);
  await expect(jsonDialog.getByRole('button', { name: 'Copy condition' })).toBeAttached();
  await close(jsonDialog);
  const ndjson = await open(jsonl);
  await expect(ndjson.getByText('Invalid lines skipped: 1')).toBeVisible();
  await expect(ndjson.getByRole('table', { name: jsonl })).toHaveAttribute('aria-rowcount', '3');
  await close(ndjson);

  const workbook = await open(xlsx);
  await expect(workbook.getByRole('cell', { name: 'Revenue' })).toBeVisible();
  await workbook.getByRole('tab', { name: 'Quarter 1' }).press('ArrowRight');
  await expect(workbook.getByRole('tab', { name: 'Quarter <U+202E>2' })).toBeFocused();
  await expect(workbook.getByRole('cell', { name: 'Expenses' })).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    workbook.getByRole('button', { name: 'Download', exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(xlsx);
  expect(await readFile(await download.path())).toEqual(book);
  await dock(workbook);
  await expect(panel.getByRole('cell', { name: 'Revenue' })).toBeVisible();
  await expect(panel.getByRole('tab', { name: 'Raw', exact: true })).toHaveCount(0);
});

test('shows flat actions and a compact inline peek, then folds it on a live multi-file arrival', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
  await page.setViewportSize({ width: 640, height: 900 });
  const reader = await registerDisposableUser(`peek_${randomUUID()}`, 'attachment-peek-test');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, { name: 'Sample attachments' });
  const csv = 'metrics.csv';
  const records = [
    'Sample,Reading,Condition,Temperature,Humidity,Pressure,Notes',
    ...Array.from(
      { length: 8 },
      (_, i) => `sample-${i + 1},${i},nominal,20,40,100,Example observation`
    ),
  ];
  await uploadFiles(reader.accessToken, roomId, [
    [csv, 'text/csv', Buffer.from(records.join('\n'))],
  ]);
  await openAttachmentRoom(page, roomId, reader, true);

  const open = (name: string) => page.getByRole('button', { name: `Open ${name}`, exact: true });
  const actions = (name: string) => open(name).locator('..');
  const preview = (name: string) =>
    actions(name).getByRole('button', { name: /^(Hide preview|Preview)$/ });
  const icon = (button: Locator) => button.locator('svg').innerHTML();
  const peek = page.getByRole('region', { name: csv, exact: true });
  const table = peek.getByRole('table');
  await expect(table.getByRole('row')).toHaveCount(6);
  await expect(page.getByText('Showing 5 of 8 rows')).toBeVisible();
  await expect(page.getByRole('searchbox')).toHaveCount(0);
  await expect(peek).toHaveCSS('overflow-y', 'hidden');
  await expect.poll(() => peek.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await expect(preview(csv)).toHaveAttribute('aria-expanded', 'true');
  await expect(preview(csv)).toHaveCSS('border-top-width', '0px');
  await expect(open(csv)).toHaveCSS('border-top-width', '0px');
  const up = await icon(preview(csv));

  const footer = page.getByRole('button', { name: `Full view: ${csv}`, exact: true });
  const dialog = page.getByRole('dialog', { name: csv, exact: true });
  const filter = dialog.getByRole('searchbox', { name: 'Filter rows…' });
  await footer.press('Enter');
  await expect(filter).toBeVisible();
  await filter.focus();
  await uploadFiles(reader.accessToken, roomId, [[HTML, 'text/html', Buffer.from(HTML_SOURCE)]]);
  await expect(preview(csv)).toHaveAttribute('aria-expanded', 'false');
  await expect(table).toHaveCount(0);
  await expect(footer).toHaveCount(0);
  await expect(filter).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(open(csv)).toBeFocused();
  expect(await icon(preview(csv))).not.toBe(up);

  await uploadFiles(reader.accessToken, roomId, [
    [PDF, 'application/pdf', textPdf([['Sample PDF']])],
  ]);
  await expect(open(HTML)).toBeVisible();
  await expect(preview(HTML)).toHaveCount(0);
  expect(await icon(open(HTML))).toEqual(await icon(open(PDF)));
  expect(await icon(open(csv))).toEqual(await icon(open(PDF)));

  await preview(csv).click();
  await expect(table).toBeVisible();
  await footer.click();
  await expect(filter).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(footer).toBeFocused();
});
