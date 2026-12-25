import { expect, test, type Page } from '@playwright/test';
import {
  ANSWER,
  ANSWER_EXCERPT,
  QUESTION,
  RECALL_ROOM,
  expectFocusedReply,
  findInHistory,
  setupRecallFixture,
} from './recallFixture';

async function closeSettings(page: Page, phone = false) {
  if (phone) await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
}

async function enableKeywords(page: Page, phone = false, beforeEnable?: () => Promise<void>) {
  await page.goto('/settings/storage');
  const group = page.getByRole('group', { name: 'Search downloaded history' });
  await expect(group.getByRole('button', { name: 'Off', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
    { timeout: 60_000 }
  );
  await beforeEnable?.();
  await group.getByRole('button', { name: 'Keywords', exact: true }).click();
  await closeSettings(page, phone);
}

async function downloadRoom(page: Page, allowDownload: () => void, phone = false) {
  await page.getByRole('option', { name: 'Download more history for this room' }).click();
  const button = page.getByRole('button', { name: 'Download entire room' });
  await expect(button).toBeEnabled();
  allowDownload();
  await button.click();
  await closeSettings(page, phone);
}

test('downloaded history opens an old reply by keyboard and survives offline @webkit', async ({
  page,
  context,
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
    await expect(results.getByText(/Thread titles: 1\b/)).toBeVisible();
    await expect(results.getByText(/No results found/)).toHaveCount(0);
    const input = results.getByRole('combobox');
    await expect(input).toHaveAttribute('aria-activedescendant', (await row.getAttribute('id'))!);
    await input.press('Enter');
    await expectFocusedReply(page);
    fixture.disconnectMatrix();
    await page.reload();
    await context.setOffline(true);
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

test('only an explicit search verification scans a legacy offline copy @webkit', async ({
  page,
}) => {
  const fixture = await setupRecallFixture(page);
  try {
    await enableKeywords(page, false, () =>
      fixture.seedLegacyDownload('/src/app/event-store/cache/db/')
    );
    await page.goto(`/home/${encodeURIComponent(RECALL_ROOM)}`);
    const palette = await findInHistory(page, 'solstice-retry');
    await expect(
      palette.getByText('Some older messages are searchable only after a room download.')
    ).toBeVisible();
    await expect(palette.getByRole('option').filter({ hasText: ANSWER_EXCERPT })).toHaveCount(0);
    await page.getByRole('option', { name: 'Download more history for this room' }).click();
    const verify = page.getByRole('button', { name: 'Verify history for search' });
    await expect(verify).toBeVisible();
    await expect(
      page.getByText('Checks older messages on the server for this room only.')
    ).toBeVisible();
    await page.getByRole('switch', { name: 'Include all media' }).click();
    const download = page.getByRole('button', { name: 'Download entire room' });
    const freshScans = () => fixture.historyRequests.filter((from) => from === null).length;
    const scansBefore = freshScans();
    await download.click();
    await expect(download).toBeVisible();
    expect(freshScans()).toBe(scansBefore);
    fixture.allowDownload();
    await verify.click();
    await expect(verify).not.toBeVisible();
    await closeSettings(page);
    const results = await findInHistory(page, 'solstice-retry');
    const hit = results.getByRole('option').filter({ hasText: ANSWER_EXCERPT });
    await expect(hit).toBeVisible();
    expect(freshScans()).toBe(scansBefore + 1);
  } finally {
    await fixture.close();
  }
});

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
      await findInHistory(page, 'solstice-retry', true);
      await downloadRoom(page, fixture.allowDownload, true);
      const downloaded = await findInHistory(page, 'solstice-retry', true);
      await expect(downloaded.getByRole('option').filter({ hasText: ANSWER_EXCERPT })).toBeVisible({
        timeout: 30_000,
      });
      await page.goto('/settings/storage');
      await page.getByRole('button', { name: 'Keywords + meaning' }).click();
      await page.getByRole('button', { name: 'Embedding provider' }).tap();
      await page.getByRole('menuitemradio', { name: 'Custom OpenAI-compatible endpoint' }).tap();
      await page.getByLabel('Embeddings URL').fill(endpoint);
      await page.getByLabel('Model', { exact: true }).fill('fixture');
      expect(fixture.calls).toEqual([]);
      await page.getByRole('button', { name: 'Test with sample text' }).tap();
      await expect(page.getByText(`Destination: ${endpoint}`, { exact: false })).toBeVisible();
      expect(fixture.calls).toEqual([['Search embedding connection test']]);
      await page.getByRole('button', { name: 'Allow meaning search' }).tap();
      await closeSettings(page, true);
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
      await expect(
        recovering.getByText(/Meaning search (paused|unavailable)\. Showing keyword matches\./)
      ).toBeVisible();
      await expect(
        recovering.getByRole('option').filter({ hasText: ANSWER_EXCERPT })
      ).toBeVisible();
      await recovering.getByRole('combobox').fill(QUESTION);
      fixture.rejectEmbeddings(false);
      await expect(recovering.getByRole('option').filter({ hasText: ANSWER })).toContainText(
        'Related'
      );
      fixture.failEmbeddings();
      await recovering.getByRole('combobox').fill('solstice-retry');
      await expect(
        recovering.getByText('Meaning search paused. Showing keyword matches.')
      ).toBeVisible();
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
