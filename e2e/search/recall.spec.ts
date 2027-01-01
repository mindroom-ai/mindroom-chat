import { expect, test, type Page } from '@playwright/test';
import { goOffline } from '../helpers/offlineApp';
import { roomMoreOptions } from '../helpers/roomMenu';
import {
  ANSWER,
  ANSWER_EXCERPT,
  QUESTION,
  RECALL_ROOM,
  expectFocusedReply,
  findInHistory,
  recallEvent,
  setupRecallFixture,
} from './recallFixture';

// Several cases load the dev app more than once before the actual search assertions.
test.describe.configure({ timeout: 120_000 });

async function closeSettings(page: Page, phone = false) {
  if (phone) await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
}

const historySettings = (page: Page) =>
  page.getByRole('group', { name: 'Search downloaded history' });

async function enableKeywords(page: Page, phone = false) {
  await page.goto('/settings/storage');
  const group = historySettings(page);
  await expect(group.getByRole('button', { name: 'Off', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
    { timeout: 60_000 }
  );
  const keywords = group.getByRole('button', { name: 'Keywords', exact: true });
  await keywords.click();
  await expect(keywords).toHaveAttribute('aria-pressed', 'true');
  await closeSettings(page, phone);
}

async function downloadRoom(page: Page, allowDownload: () => void, phone = false) {
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  if (await palette.isVisible()) await palette.getByRole('combobox').press('Escape');
  await roomMoreOptions(page).press('Enter');
  await page.getByRole('menuitem', { name: 'Room Settings', exact: true }).click();
  if (phone) await page.getByRole('button', { name: 'General', exact: true }).tap();
  const button = page.getByRole('button', { name: 'Download entire room' });
  await expect(button).toBeEnabled();
  allowDownload();
  await button.click();
  await closeSettings(page, phone);
}

test('downloaded history opens an old reply by keyboard and survives offline @webkit', async ({
  page,
  context,
  baseURL,
  browserName,
}) => {
  test.setTimeout(270_000);
  const fixture = await setupRecallFixture(page, 25_004);
  try {
    await enableKeywords(page);
    await page.goto(`/home/${encodeURIComponent(RECALL_ROOM)}`);
    const palette = await findInHistory(page, 'solstice-retry');
    await expect(
      palette.getByText('Some older messages are searchable only after a room download.')
    ).toBeVisible();
    await expect(palette.getByRole('option').filter({ hasText: ANSWER_EXCERPT })).toHaveCount(0);
    await downloadRoom(page, fixture.allowDownload);
    const results = await findInHistory(page, 'solstice-retry');
    const row = results.getByRole('option').filter({ hasText: ANSWER_EXCERPT });
    await expect(row).toBeVisible({ timeout: 90_000 });
    await expect(results.getByText(/No results found/)).toHaveCount(0);
    const input = results.getByRole('combobox');
    await expect(input).toHaveAttribute('aria-activedescendant', (await row.getAttribute('id'))!);
    await input.press('Enter');
    await expectFocusedReply(page);
    fixture.disconnectMatrix();
    await goOffline(context, baseURL!, browserName);
    await page.reload();
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    const offline = await findInHistory(page, 'solstice-retry');
    await expect(offline.getByText('Showing downloaded history')).toBeVisible();
    const cached = offline.getByRole('option').filter({ hasText: ANSWER_EXCERPT });
    await expect(cached).toBeVisible({ timeout: 90_000 });
    await offline.getByRole('combobox').press('Enter');
    await expectFocusedReply(page);
    expect(fixture.sent).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test('finds an older offline copy without downloading it again @webkit', async ({ page }) => {
  const fixture = await setupRecallFixture(page);
  try {
    const roomUrl = `/home/${encodeURIComponent(RECALL_ROOM)}`;
    await enableKeywords(page);
    await page.goto(roomUrl);
    await expect(page.getByRole('button', { name: 'Find anything', exact: true })).toBeVisible({
      timeout: 60_000,
    });
    await fixture.provider(false);
    await fixture.seedLegacyDownload('/src/app/event-store/cache/db/');
    await page.reload();
    const freshScans = () => fixture.historyRequests.filter((from) => from === null).length;
    const scansBefore = freshScans();
    const palette = await findInHistory(page, 'solstice-retry');
    await expect(palette.getByRole('option').filter({ hasText: ANSWER_EXCERPT })).toBeVisible();
    expect(freshScans()).toBe(scansBefore);
    expect(fixture.calls).toEqual([]);
    await page.goto('/settings/storage');
    const off = historySettings(page).getByRole('button', { name: 'Off', exact: true });
    await off.click();
    await expect(off).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await page.goto(roomUrl);
    const disabled = await findInHistory(page, 'solstice-retry');
    await expect(
      disabled.getByText('No results found for “solstice-retry”', { exact: true })
    ).toBeVisible();
    expect(fixture.calls).toEqual([]);
  } finally {
    await fixture.close();
  }
});

async function allowMeaning(page: Page, endpoint: string, phone: boolean, calls: string[][]) {
  await page.goto('/settings/storage');
  await page.getByRole('button', { name: 'Keywords + meaning' }).click();
  await page.getByRole('button', { name: 'Embedding provider' }).click();
  await page.getByRole('menuitemradio', { name: 'Custom OpenAI-compatible endpoint' }).click();
  await page.getByLabel('Embeddings URL').fill(endpoint);
  await page.getByLabel('Model', { exact: true }).fill('fixture');
  expect(calls).toEqual([]);
  await page.getByRole('button', { name: 'Test with sample text' }).click();
  await expect(page.getByText(`Destination: ${endpoint}`, { exact: false })).toBeVisible();
  expect(calls).toEqual([['Search embedding connection test']]);
  await page.getByRole('button', { name: 'Allow meaning search' }).click();
  await closeSettings(page, phone);
}

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test('only approved meaning search sends text to a mock provider @webkit', async ({
    page,
    browserName,
  }) => {
    const fixture = await setupRecallFixture(page);
    try {
      // Chromium uses intercepted HTTPS; WebKit uses the fixture's local HTTP endpoint.
      const endpoint = await fixture.provider(browserName === 'webkit');
      await enableKeywords(page, true);
      await page.goto(`/home/${encodeURIComponent(RECALL_ROOM)}`);
      await downloadRoom(page, fixture.allowDownload, true);
      const downloaded = await findInHistory(page, 'solstice-retry', true);
      await expect(downloaded.getByRole('option').filter({ hasText: ANSWER_EXCERPT })).toBeVisible({
        timeout: 30_000,
      });
      await allowMeaning(page, endpoint, true, fixture.calls);
      await expect
        .poll(() => fixture.calls.flat().includes(ANSWER), { timeout: 30_000 })
        .toBe(true);
      const results = await findInHistory(page, QUESTION, true);
      const hit = results.getByRole('option').filter({ hasText: ANSWER });
      await expect(hit).toContainText('Related');
      await expect(hit.getByText('Quarterly checklist', { exact: true })).toBeInViewport({
        ratio: 0.9,
      });
      await hit.tap();
      await expectFocusedReply(page);
      fixture.rejectEmbeddings(true);
      const recovering = await findInHistory(page, 'solstice-retry', true);
      await expect.poll(fixture.refusedKeywordQueries).toBeGreaterThan(0);
      await expect(
        recovering.getByRole('option').filter({ hasText: ANSWER_EXCERPT })
      ).toBeVisible();
      await recovering.getByRole('combobox').fill(QUESTION);
      fixture.rejectEmbeddings(false);
      await expect(recovering.getByRole('option').filter({ hasText: ANSWER })).toContainText(
        'Related'
      );
      fixture.failEmbeddings();
      const refusedBefore = fixture.refusedKeywordQueries();
      await recovering.getByRole('combobox').fill('solstice-retry');
      await expect.poll(fixture.refusedKeywordQueries).toBeGreaterThan(refusedBefore);
      await expect(
        recovering.getByRole('option').filter({ hasText: ANSWER_EXCERPT })
      ).toBeVisible();
      expect(fixture.madeAuthenticatedEmbeddingRequest()).toBe(false);
      expect(fixture.sent).toEqual([]);
    } finally {
      await fixture.close();
    }
  });
});

for (const tab of ['All', 'Messages'] as const) {
  test(`server-only phrase ranks above downloaded history and opens the exact event on ${tab} @webkit`, async ({
    page,
  }) => {
    const exact = recallEvent('$server_phrase', 'The blue spark appeared by the pier.', 5);
    const shared = recallEvent('$shared_phrase', 'The blue spark shone by the lighthouse.', 4);
    const near = Array.from({ length: 25 }, (_, i) =>
      recallEvent(`$near_${i}`, `The spark behind blue glass: sample ${i}.`, 100 + i)
    );
    const fixture = await setupRecallFixture(page, 12, {
      downloaded: [shared, ...near],
      serverHits: [near[0]!, shared, exact],
    });
    try {
      await enableKeywords(page);
      await page.goto(`/home/${encodeURIComponent(RECALL_ROOM)}`);
      await downloadRoom(page, fixture.allowDownload);
      const ready = await findInHistory(page, 'spark blue');
      await expect(
        ready.getByRole('group', { name: 'Messages', exact: true }).locator('[data-kind="message"]')
      ).toHaveCount(27);
      await ready.getByRole('combobox').press('Escape');
      let releaseSearch = () => {};
      const answer = new Promise<void>((resolve) => {
        releaseSearch = resolve;
      });
      await page.route('**/_matrix/client/**/search', async (route) => {
        await answer;
        await route.fallback();
      });
      const palette = await findInHistory(page, 'blue spark', false, tab);
      const rows = palette
        .getByRole('group', { name: 'Messages', exact: true })
        .locator('[data-kind="message"]');
      try {
        await expect(rows.first()).toContainText('blue spark shone');
      } finally {
        releaseSearch();
      }
      const serverOnly = rows.filter({ hasText: 'blue spark appeared' });
      await expect(serverOnly).toBeVisible();
      await expect(rows.nth(2)).toContainText('spark behind blue glass');
      expect((await rows.allTextContents()).slice(0, 2).join(' ')).toContain('blue spark appeared');
      await serverOnly.click();
      await expect(page.locator('[data-message-id="$server_phrase"]')).toHaveAttribute(
        'data-message-highlighted',
        'true'
      );
    } finally {
      await fixture.close();
    }
  });

  test(`resting mouse and Enter stay on their message through index and vector blocks on ${tab} @webkit`, async ({
    page,
    browserName,
  }) => {
    await page.addInitScript(() => {
      window.Worker = class extends Worker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          this.addEventListener(
            'message',
            ({ data }: MessageEvent<{ admitted?: string[]; scores?: unknown[] }>) => {
              const counts = document.documentElement.dataset;
              if (data.admitted)
                counts.recallBatches = String(Number(counts.recallBatches ?? 0) + 1);
              if (data.scores) counts.recallBlocks = String(Number(counts.recallBlocks ?? 0) + 1);
            }
          );
        }
        override postMessage(
          data: unknown,
          transfer: Transferable[] | StructuredSerializeOptions = {}
        ) {
          const send = () => {
            if (Array.isArray(transfer)) super.postMessage(data, transfer);
            else super.postMessage(data, transfer);
          };
          if (
            (data as { action?: string })?.action === 'score' &&
            !document.documentElement.dataset.releaseRecall
          )
            document.addEventListener('release-recall-blocks', send, { once: true });
          else send();
        }
      };
    });
    const query = 'blue spark';
    const kept = recallEvent('$kept', 'A spark behind some blue glass.', 50);
    const under = recallEvent('$under', 'A spark in the blue display.', 51);
    const fill = Array.from({ length: 265 }, (_, i) =>
      recallEvent(`$background_${i}`, `Sample background entry ${i}`, i)
    );
    const newest = recallEvent('$newest', 'The blue spark appeared later.', fill.length);
    const fixture = await setupRecallFixture(page, 12, { downloaded: [kept, under, ...fill] });
    try {
      const endpoint = await fixture.provider(browserName === 'webkit');
      await page.goto(`/home/${encodeURIComponent(RECALL_ROOM)}`);
      await downloadRoom(page, fixture.allowDownload);
      await allowMeaning(page, endpoint, false, fixture.calls);
      await expect
        .poll(
          () =>
            fixture.calls.flat().filter((text) => text.startsWith('Sample background entry'))
              .length,
          { timeout: 60_000 }
        )
        .toBeGreaterThan(256);
      // Closing Storage opened Home, so return to the room before checking its timeline.
      await page.getByRole('link', { name: 'Project archive', exact: true }).click();
      await expect(roomMoreOptions(page)).toBeVisible();
      const palette = await findInHistory(page, query, false, tab);
      const messages = palette.getByRole('group', { name: 'Messages', exact: true });
      const rows = messages.locator('[data-kind="message"]');
      await expect(rows).toHaveCount(2);
      await expect(messages.getByRole('option', { name: /See all results/ })).toBeVisible();
      const target = rows.first();
      const box = await target.boundingBox();
      if (!box) throw new Error('Missing result bounds');
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await page.mouse.move(point.x, point.y);
      const input = palette.getByRole('combobox');
      const selected = await input.getAttribute('aria-activedescendant');
      const ids = () => rows.evaluateAll((elements) => elements.map(({ id }) => id));
      const before = await ids();
      const underMouse = () =>
        page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y)?.closest('[role="option"]')?.id,
          point
        );
      expect(await underMouse()).toBe(before[0]);
      expect(selected).toBe(before[0]);
      const readCount = async (name: string) =>
        Number(await page.locator('html').getAttribute(name));
      const batches = await readCount('data-recall-batches');
      await page.evaluate(() => {
        document.documentElement.dataset.releaseRecall = 'true';
        document.dispatchEvent(new Event('release-recall-blocks'));
      });
      fixture.pushEvent(newest);
      await expect.poll(() => readCount('data-recall-batches')).toBeGreaterThan(batches);
      await expect.poll(() => readCount('data-recall-blocks')).toBeGreaterThan(1);
      await expect(page.locator('[data-message-id="$newest"]')).toBeAttached();
      await expect
        .poll(() => fixture.calls.flat().includes(newest.content.body as string))
        .toBe(true);
      expect(await ids()).toEqual(before);
      expect(await underMouse()).toBe(before[0]);
      await expect(input).toHaveAttribute('aria-activedescendant', selected!);

      fixture.pushEvent({
        ...recallEvent('$removed', '', fill.length + 1),
        type: 'm.room.redaction',
        content: { redacts: '$under' },
      });
      await expect(rows).toHaveCount(1);
      await expect(input).not.toHaveAttribute('aria-activedescendant');
      expect(await underMouse()).toBe((await ids())[0]);
      await page.mouse.down();
      await page.mouse.up();
      await expect(palette).toBeVisible();
      await input.press('Enter');
      await expect(palette).toBeVisible();
      await expect(page.locator('[data-message-highlighted="true"]')).toHaveCount(0);
      await input.press('ArrowDown');
      await input.press('Enter');
      await expect(page.locator('[data-message-id="$kept"]')).toHaveAttribute(
        'data-message-highlighted',
        'true'
      );

      const reopened = await findInHistory(page, query, false, tab);
      const viewport = reopened.getByRole('tabpanel');
      const reopenedRows = viewport
        .getByRole('group', { name: 'Messages', exact: true })
        .locator('[data-kind="message"]');
      await expect(reopenedRows).toHaveCount(2);
      const [firstBox, nextBox] = await Promise.all([
        reopenedRows.first().boundingBox(),
        reopenedRows.last().boundingBox(),
      ]);
      if (!firstBox || !nextBox) throw new Error('Missing reopened result bounds');
      await viewport.evaluate((node, height) => {
        node.style.maxHeight = `${height}px`;
      }, firstBox.height + nextBox.height);
      const first = await reopenedRows.first().boundingBox();
      if (!first) throw new Error('Missing scrolled result bounds');
      const wheelPoint = { x: first.x + first.width / 2, y: first.y + first.height / 2 };
      await page.mouse.move(wheelPoint.x - 10, wheelPoint.y);
      await page.mouse.move(wheelPoint.x, wheelPoint.y);
      const [beforeWheel, afterWheel] = await reopenedRows.evaluateAll((rows) =>
        rows.map(({ id }) => id)
      );
      await page.mouse.wheel(0, nextBox.y - firstBox.y);
      await expect
        .poll(() =>
          page.evaluate(
            ({ x, y }) => document.elementFromPoint(x, y)?.closest('[role="option"]')?.id,
            wheelPoint
          )
        )
        .toBe(afterWheel);
      await expect(reopened.getByRole('combobox')).toHaveAttribute(
        'aria-activedescendant',
        beforeWheel!
      );
      await page.mouse.down();
      await page.mouse.up();
      await expect(reopened).not.toBeVisible();
    } finally {
      await fixture.close();
    }
  });
}
