import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  SUBMISSION_CONTENT_KEY,
  type SubmissionPart,
} from '../../src/app/matrix/protocol/submission';
import { loginWithPassword } from '../helpers/auth';
import {
  attachBrowserDiagnostics,
  expectNoUnexpectedBrowserDiagnostics,
} from '../helpers/browserDiagnostics';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  joinRoom,
  matrixFetch,
  seedRoomOverviewState,
  sendRoomMessage,
  type MatrixSession,
} from '../helpers/matrix';

const SHOTS = process.env.FILE_INLINE_PREVIEW_SHOTS;
const ROOM_NAME = 'Queue Lab';
const PASSWORD = 'file-inline-preview-spec-password';
const VIEWPORT = { width: 1280, height: 900 };
const DIFF = {
  name: 'retry-policy.diff',
  mimeType: 'application/octet-stream',
  source: [
    '--- a/retry_policy.py',
    '+++ b/retry_policy.py',
    '@@ -1,3 +1,3 @@',
    '-MAX_ATTEMPTS = 2',
    '+MAX_ATTEMPTS = 4',
    ' BACKOFF_SECONDS = 0.5',
    ' JITTER_SECONDS = 0.2',
    '',
  ].join('\n'),
};
const PYTHON = {
  name: 'worker_pool.py',
  mimeType: 'text/x-python',
  source: [
    'from collections import deque',
    '',
    'def next_job(queue: deque) -> str | None:',
    '    return queue.popleft() if queue else None',
    '',
  ].join('\n'),
};
const LOG_START = 'INFO queue monitor started';
const LOG_END = 'INFO queue monitor stopped';
const LOG = {
  name: 'queue-monitor.log',
  mimeType: 'text/plain',
  source: `${LOG_START}\n${'INFO worker pool idle; no work to retry\n'.repeat(6_000)}${LOG_END}\n`,
};

type FileFixture = { name: string; mimeType: string; source: string };

const sendFile = async (
  writer: MatrixSession,
  roomId: string,
  { name, mimeType, source }: FileFixture,
  submission?: SubmissionPart
) => {
  const response = await fetch(`${HOMESERVER}/_matrix/media/v3/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${writer.accessToken}`, 'Content-Type': mimeType },
    body: source,
  });
  expect(response.ok, `uploading ${name}`).toBe(true);
  const { content_uri: url } = (await response.json()) as { content_uri: string };
  const eventId = await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
    msgtype: 'm.file',
    body: name,
    url,
    info: { mimetype: mimeType, size: Buffer.byteLength(source) },
    ...(submission && { [SUBMISSION_CONTENT_KEY]: submission }),
  });
  return { eventId, mediaId: url.slice(url.lastIndexOf('/') + 1) };
};

const row = (page: Page, eventId: string) => page.locator(`[data-message-id="${eventId}"]`).first();
const button = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true });
const code = (scope: Locator) => scope.locator('pre code');
const actions = (scope: Locator) => scope.locator('[data-code-block-actions]');

const capturePreviews = async (
  page: Page,
  diffRow: Locator,
  pythonRow: Locator,
  logRow: Locator
) => {
  const directory = SHOTS;
  if (!directory) return;
  const rows = diffRow.or(pythonRow).or(logRow);
  const framePreviews = () =>
    rows.evaluateAll((elements) => {
      let timeline = elements[0]?.closest('[data-timeline-rows]')?.parentElement;
      while (timeline && !/auto|scroll|overlay/.test(getComputedStyle(timeline).overflowY)) {
        timeline = timeline.parentElement;
      }
      if (!timeline || elements.length !== 3) return null;
      const style = getComputedStyle(timeline);
      const rect = timeline.getBoundingClientRect();
      const topInset = Number.parseFloat(style.scrollPaddingTop) || 0;
      const bottomInset = Number.parseFloat(style.scrollPaddingBottom) || 0;
      const visibleTop = Math.max(0, Math.ceil(rect.top + topInset));
      const visibleBottom = Math.min(innerHeight, Math.floor(rect.bottom - bottomInset));
      const boxes = elements.map((element) => element.getBoundingClientRect());
      if (boxes.some((box) => box.width === 0 || box.height === 0)) return null;
      const top = Math.min(...boxes.map((box) => box.top));
      const bottom = Math.max(...boxes.map((box) => box.bottom));
      if (top < visibleTop || bottom > visibleBottom) {
        timeline.scrollBy({
          top: top < visibleTop ? Math.floor(top - visibleTop) : Math.ceil(bottom - visibleBottom),
          behavior: 'instant',
        });
        return null;
      }
      const padding = 16;
      const x = Math.max(0, Math.floor(Math.min(...boxes.map((box) => box.left))) - padding);
      const y = Math.max(visibleTop, Math.floor(top) - padding);
      const right = Math.min(
        innerWidth,
        Math.ceil(Math.max(...boxes.map((box) => box.right))) + padding
      );
      const end = Math.min(visibleBottom, Math.ceil(bottom) + padding);
      return { x, y, width: right - x, height: end - y };
    });

  await page.mouse.move(0, 0);
  const capture = async (colorScheme: 'dark' | 'light') => {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme-kind', colorScheme);
    await expect(page.locator('[data-message-toolbar]')).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);
    let clip: Awaited<ReturnType<typeof framePreviews>> | undefined;
    await expect
      .poll(
        async () => {
          clip = await framePreviews();
          return clip;
        },
        { message: 'all three attachment rows fit between the timeline header and composer' }
      )
      .not.toBeNull();
    if (!clip) throw new Error('Missing attachment row framing for screenshot');
    await page.screenshot({
      path: `${directory}/file-inline-preview-${colorScheme}.png`,
      clip,
      animations: 'disabled',
    });
  };
  await capture('dark');
  await capture('light');
};

// Let Playwright hold the Bubble attachment request instead of the service worker fetching it.
test.use({ viewport: VIEWPORT, serviceWorkers: 'block' });

test('small file previews open inline and a large log waits for Preview', async ({
  page,
  context,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(120_000);
  const run = randomUUID();
  const reader = await registerDisposableUser(`preview_reader_${run}`, PASSWORD);
  const writer = await registerDisposableUser(`preview_writer_${run}`, PASSWORD);
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(writer.userId)}/displayname`, {
    method: 'PUT',
    accessToken: writer.accessToken,
    body: JSON.stringify({ displayname: 'Avery Park' }),
  });
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: ROOM_NAME,
    invite: [writer.userId],
  });
  await joinRoom(HOMESERVER, writer.accessToken, roomId);
  const diff = await sendFile(writer, roomId, DIFF);
  const python = await sendFile(writer, roomId, PYTHON);
  const log = await sendFile(writer, roomId, LOG);

  const diagnostics = attachBrowserDiagnostics(page);
  const downloads: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') return;
    const { pathname } = new URL(request.url());
    const mediaId = /\/_matrix\/(?:client\/v1\/media|media\/v3)\/download\/[^/]+\/([^/]+)/.exec(
      pathname
    )?.[1];
    if (mediaId) downloads.push(mediaId);
  });
  const countDownloads = ({ mediaId }: { mediaId: string }) =>
    downloads.filter((downloaded) => downloaded === mediaId).length;

  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await seedSettings(page, {
    mediaAutoLoad: true,
    useSystemTheme: true,
    lightThemeId: 'light-theme',
    darkThemeId: 'dark-theme',
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'threaded' });
  await page.evaluate(
    (path) => {
      window.history.pushState(null, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    },
    `/home/${encodeURIComponent(roomId)}/`
  );

  const diffRow = row(page, diff.eventId);
  const pythonRow = row(page, python.eventId);
  const logRow = row(page, log.eventId);
  const diffCode = code(diffRow);
  const pythonCode = code(pythonRow);
  await expect(diffCode).toBeVisible({ timeout: 30_000 });
  await expect(pythonCode).toBeVisible();
  expect(await diffCode.textContent()).toBe(DIFF.source);
  expect(await pythonCode.textContent()).toBe(PYTHON.source);
  await expect(pythonCode.locator('.token.keyword').first()).toBeVisible();

  // Additions and removals are separate lines with distinct treatments, not a plain text block.
  const removed = diffCode.getByText('-MAX_ATTEMPTS = 2', { exact: true });
  const added = diffCode.getByText('+MAX_ATTEMPTS = 4', { exact: true });
  await expect(removed).toBeVisible();
  await expect(added).toBeVisible();
  await expect(removed).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(added).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const removalColor = await removed.evaluate((line) => getComputedStyle(line).backgroundColor);
  await expect(added).not.toHaveCSS('background-color', removalColor);

  const logToggle = button(logRow, 'Preview');
  const logSize = `${(Buffer.byteLength(LOG.source) / 1000).toFixed(1)} KB`;
  await expect(logRow.getByText(LOG.name, { exact: true })).toBeVisible();
  await expect(logRow.getByText(logSize)).toBeVisible();
  await expect(logToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(code(logRow)).toHaveCount(0);
  await capturePreviews(page, diffRow, pythonRow, logRow);
  expect([countDownloads(diff), countDownloads(python), countDownloads(log)]).toEqual([1, 1, 0]);

  await expect(button(diffRow, `Open ${DIFF.name}`)).toBeEnabled();
  await expect(button(diffRow, `Download ${DIFF.name}`)).toBeEnabled();
  const toolbar = actions(diffRow);
  const wrap = button(toolbar, 'Wrap lines');
  await expect(wrap).toHaveAttribute('aria-pressed', 'true');
  await wrap.click();
  await expect(wrap).toHaveAttribute('aria-pressed', 'false');
  await wrap.click();

  await button(toolbar, 'Copy code').click();
  await expect(button(toolbar, 'Copied')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(DIFF.source);

  const lastDiffLine = diffCode.getByText('JITTER_SECONDS = 0.2', { exact: true });
  await expect(lastDiffLine).not.toBeInViewport();
  await button(toolbar, 'Expand').click();
  await expect(lastDiffLine).toBeInViewport();
  await button(toolbar, 'Collapse').click();
  await expect(lastDiffLine).not.toBeInViewport();

  await button(diffRow, 'Hide preview').click();
  await expect(diffCode).toHaveCount(0);
  await expect(button(diffRow, 'Preview')).toHaveAttribute('aria-expanded', 'false');
  await button(diffRow, 'Preview').click();
  await expect(button(diffRow, 'Hide preview')).toHaveAttribute('aria-expanded', 'true');
  await expect(diffCode).toHaveText(DIFF.source);
  await button(diffRow, `Open ${DIFF.name}`).click();
  const viewer = page.getByRole('dialog', { name: DIFF.name, exact: true });
  await expect(viewer).toBeVisible();
  await expect(code(viewer)).toHaveText(DIFF.source);
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  await expect(diffCode).toBeVisible();

  expect(countDownloads(log)).toBe(0);
  await logToggle.click();
  await expect(code(logRow)).toContainText(LOG_START);
  await expect(code(logRow)).toContainText(LOG_END);
  await button(logRow, 'Hide preview').click();
  await expect(code(logRow)).toHaveCount(0);
  expect([countDownloads(diff), countDownloads(python), countDownloads(log)]).toEqual([1, 1, 1]);
  expect(diagnostics.pageErrors).toEqual([]);
  await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'inline file previews');
});

const cardFor = (scope: Locator, name: string) =>
  button(scope, `Download ${name}`).locator('xpath=ancestor::*[@data-file-actions]/../..');

const expectFileActionsClickable = (card: Locator) =>
  expect
    .poll(() =>
      card.locator('[data-file-actions] > button:enabled').evaluateAll((nodes) =>
        nodes
          .filter((node) => {
            const { x, y, width, height } = node.getBoundingClientRect();
            return !node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
          })
          .map((node) => node.getAttribute('aria-label'))
      )
    )
    .toEqual([]);

test('a second preview in the same own bubble closes under the stationary pointer', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(120_000);
  const sender = await registerDisposableUser(`bubble_files_${randomUUID()}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, sender.accessToken, { name: 'Grouped previews' });
  const first = { name: 'notes.txt', mimeType: 'text/plain', source: 'Draft notes' };
  const second = { name: 'status.txt', mimeType: 'text/plain', source: 'Ready' };
  const part = (index: number): SubmissionPart => ({
    id: 'text-pair',
    version: 2,
    index,
    total: 2,
    role: 'attachment',
    more: index === 0,
  });
  const { eventId } = await sendFile(sender, roomId, first, part(0));
  await sendFile(sender, roomId, second, part(1));
  // Put the bubble in scrollable history so resizing it does not follow the live end.
  for (let index = 0; index < 8; index += 1) {
    await sendRoomMessage(HOMESERVER, sender.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Note ${index}\nQueued\nIn progress\nReady`,
    });
  }

  await seedSettings(page, { mediaAutoLoad: false, isPeopleDrawer: false, messageLayout: 2 });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...sender });
  await seedRoomOverviewState({ page, roomId, userId: sender.userId, viewMode: 'classic' });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);

  const bubble = row(page, eventId);
  const firstCard = cardFor(bubble, first.name);
  const secondCard = cardFor(bubble, second.name);
  await button(firstCard, 'Preview').click();
  await expect(code(firstCard)).toHaveText(first.source);
  await bubble.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));

  const preview = button(secondCard, 'Preview');
  await preview.hover();
  const { x, y, width, height } = (await preview.boundingBox())!;
  await page.mouse.click(x + width / 2, y + height / 2);
  await expect(code(secondCard)).toHaveText(second.source);
  await page.mouse.down();
  await page.mouse.up();
  await expect(preview).toHaveAttribute('aria-expanded', 'false');
  await expect(code(secondCard)).toHaveCount(0);
  await expect(code(firstCard)).toHaveText(first.source);
});

// Each layout uploads its own fixtures in a fresh context. The Bubble request cannot hit the
// attachment cache from an earlier preview, and the sticky-header case has its own scroll state.
for (const [label, layout, narrow = false] of [
  ['Classic', 0],
  ['Compact', 1],
  ['Bubble', 2],
  ['narrow Classic', 0, true],
] as const) {
  test(`mixed sent files align until a drawer opens in ${label}`, async ({ page }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    test.setTimeout(120_000);
    const bubble = layout === 2;
    const sender = await registerDisposableUser(`file_width_${randomUUID()}`, PASSWORD);
    const roomId = await createRoom(HOMESERVER, sender.accessToken, { name: 'Mixed attachments' });
    const csv = { name: 'telemetry.csv', mimeType: 'text/csv', source: 'id\n1\n' };
    const xlsx = {
      name: 'inventory.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      source: 'Placeholder sheet',
    };
    const json = { name: 'config.json', mimeType: 'application/json', source: '{}' };
    const jsonl = { name: 'events.jsonl', mimeType: 'application/jsonl', source: '{}\n{}\n' };
    const telemetry = await sendFile(sender, roomId, csv);
    const sheet = await sendFile(sender, roomId, xlsx);
    const config = await sendFile(sender, roomId, json);
    const part = (index: number): SubmissionPart => ({
      id: 'sample-batch',
      version: 2,
      index,
      total: 3,
      role: 'attachment',
      more: index < 2,
    });
    const pdf = await sendFile(
      sender,
      roomId,
      { name: 'summary.pdf', mimeType: 'application/pdf', source: '%PDF-1.7\n' },
      part(0)
    );
    await sendFile(sender, roomId, { ...xlsx, name: 'archive.xlsx' }, part(1));
    await sendFile(sender, roomId, jsonl, part(2));

    // Exercise the Classic and Compact rows in history, away from live-end scroll anchoring.
    if (!bubble) {
      for (let index = 0; index < 24; index += 1) {
        await sendRoomMessage(HOMESERVER, sender.accessToken, roomId, {
          msgtype: 'm.text',
          body: `Later note ${index}`,
        });
      }
    }

    await seedSettings(page, {
      mediaAutoLoad: false,
      isPeopleDrawer: false,
      messageLayout: layout,
    });
    await loginWithPassword(page, { homeserver: HOMESERVER, ...sender });
    await seedRoomOverviewState({ page, roomId, userId: sender.userId, viewMode: 'classic' });
    if (!bubble) {
      await page.setViewportSize(
        narrow ? { width: 390, height: 844 } : { ...VIEWPORT, width: 1536 }
      );
    }
    await page.goto(`/home/${encodeURIComponent(roomId)}/`);

    const target = row(page, telemetry.eventId);
    const card = cardFor(target, csv.name);
    const groupedRow = row(page, pdf.eventId);
    const group = groupedRow.locator('[data-attachment-file-group]');
    const siblings = cardFor(row(page, sheet.eventId), xlsx.name)
      .or(cardFor(row(page, config.eventId), json.name))
      .or(cardFor(groupedRow, jsonl.name))
      .or(group);
    const preview = button(target, 'Preview');

    await expect(preview).toBeVisible({ timeout: 30_000 });
    await expect(siblings).toHaveCount(4);
    await expect(button(group, 'Download archive.xlsx')).toBeVisible();
    const rem = await page.evaluate(() =>
      parseFloat(getComputedStyle(document.documentElement).fontSize)
    );
    const expectedWidth = narrow
      ? await card.evaluate((el) => el.parentElement!.getBoundingClientRect().width)
      : 29 * rem;
    const expectWidths = (cards: Locator, count: number) =>
      expect
        .poll(() => cards.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width)))
        .toEqual(Array<number>(count).fill(expectedWidth));
    await expectWidths(card.or(siblings), 5);
    const downloads = card.or(siblings).getByRole('button', { name: /^Download / });
    const copies = card.or(siblings).getByRole('button', { name: /^Copy Link:/ });
    for (const actions of [downloads, copies]) {
      expect(
        await actions.evaluateAll((els) =>
          els.map((el) => el.getBoundingClientRect().right - els[0]!.getBoundingClientRect().right)
        )
      ).toEqual(Array<number>(6).fill(0));
    }

    if (!bubble) {
      const headerOverlap = narrow ? 16 : 0;
      await expect
        .poll(() =>
          target.evaluate((el, overlap) => {
            let scroll = el.parentElement;
            while (scroll && !/auto|scroll/.test(getComputedStyle(scroll).overflowY))
              scroll = scroll.parentElement;
            if (!scroll) throw new Error('No timeline scroller');
            const headerBottom =
              scroll.getBoundingClientRect().top +
              parseFloat(getComputedStyle(scroll).scrollPaddingTop);
            scroll.scrollBy({
              top: el.getBoundingClientRect().top - headerBottom + overlap,
              behavior: 'instant',
            });
            return Math.round(headerBottom - el.getBoundingClientRect().top);
          }, headerOverlap)
        )
        .toBe(headerOverlap);
    }
    await preview.hover();
    const toolbar = target.locator('[data-message-toolbar]');
    await expect(toolbar).toHaveCount(1);
    await expectFileActionsClickable(card);
    const toggle = (await preview.boundingBox())!;
    const x = toggle.x + toggle.width / 2;
    const y = toggle.y + toggle.height / 2;
    const expectOpenWidth = () =>
      expect
        .poll(() =>
          card.evaluate((el, bubble) => {
            const fold = el.closest('[data-message-fold]')!;
            const available = fold.getBoundingClientRect().width;
            if (bubble) {
              const box = fold.parentElement!;
              const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
              const cap = Math.min(40 * rem, box.parentElement!.getBoundingClientRect().width);
              if (Math.abs(box.getBoundingClientRect().width - cap) > 0.05) return false;
            }
            const rect = el.getBoundingClientRect();
            return (
              rect.width === available &&
              rect.left >= 0 &&
              rect.right <= innerWidth &&
              document.documentElement.scrollWidth === innerWidth
            );
          }, bubble)
        )
        .toBe(true);

    // Hold the real media response so the short Bubble drawer must also fill its width while busy.
    let intercepted = false;
    let release: (() => void) | undefined;
    if (bubble) {
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(
        (url) =>
          url.pathname.includes('/download/') && url.pathname.endsWith(`/${telemetry.mediaId}`),
        async (route) => {
          intercepted = true;
          await held;
          await route.continue();
        },
        { times: 1 }
      );
    }
    try {
      await page.mouse.click(x, y);
      if (bubble) {
        await expect
          .poll(() => intercepted, { message: 'fresh Bubble media was requested' })
          .toBe(true);
        await expect(card.locator('[aria-busy="true"]')).toBeVisible();
        await expectOpenWidth();
        await expect(toolbar).toHaveCount(1);
        await expectFileActionsClickable(card);
      }
    } finally {
      release?.();
    }
    await expect(code(target)).toHaveText(csv.source);
    await expectOpenWidth();
    expect((await card.boundingBox())!.width).toBeGreaterThanOrEqual(
      expectedWidth + (narrow ? 0 : 1)
    );
    await expectWidths(siblings, 4);
    await expect(toolbar).toHaveCount(1);
    await expectFileActionsClickable(card);
    // Do not let a locator follow a toggle that moved when the drawer widened.
    await page.mouse.click(x, y);
    await expect(preview).toHaveAttribute('aria-expanded', 'false');
    await expect(code(target)).toHaveCount(0);
    await expectWidths(card.or(siblings), 5);
    await expect(toolbar).toHaveCount(1);
    await expectFileActionsClickable(card);
    if (narrow) await expectFileActionsClickable(groupedRow);
  });
}
