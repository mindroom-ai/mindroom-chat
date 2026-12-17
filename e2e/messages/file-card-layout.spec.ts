import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { SUBMISSION_CONTENT_KEY } from '../../src/app/matrix/protocol/submission';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { seedRoomOverviewState, sendRoomMessage, type MatrixSession } from '../helpers/matrix';

const PASSWORD = 'file-card-layout-spec-password';
const CSV = { name: 'sample.csv', mimeType: 'text/csv', source: 'id\n1\n' };
const SHEET = {
  name: 'sample.xlsx',
  mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  source: 'Placeholder sheet',
};
const JSON_FILE = { name: 'sample.json', mimeType: 'application/json', source: '{}' };
const BATCH = [
  { name: 'sample.pdf', mimeType: 'application/pdf', source: '%PDF-1.7\n' },
  { ...SHEET, name: 'extra.xlsx' },
  { name: 'sample.jsonl', mimeType: 'application/jsonl', source: '{}\n{}\n' },
] as const;

const sendFile = async (
  sender: MatrixSession,
  roomId: string,
  { name, mimeType, source }: typeof CSV,
  extra?: Record<string, unknown>
) => {
  const response = await fetch(`${HOMESERVER}/_matrix/media/v3/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sender.accessToken}`, 'Content-Type': mimeType },
    body: source,
  });
  expect(response.ok, `uploading ${name}`).toBe(true);
  const { content_uri: url } = (await response.json()) as { content_uri: string };
  const eventId = await sendRoomMessage(HOMESERVER, sender.accessToken, roomId, {
    msgtype: 'm.file',
    body: name,
    url,
    info: { mimetype: mimeType, size: Buffer.byteLength(source) },
    ...extra,
  });
  return { eventId, mediaId: url.slice(url.lastIndexOf('/') + 1) };
};

const newRoom = async () => {
  const sender = await registerDisposableUser(`file_layout_${randomUUID()}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, sender.accessToken, { name: 'Sample files' });
  return { sender, roomId };
};

async function openRoom(
  page: Page,
  sender: DisposableUser,
  roomId: string,
  layout: number,
  narrow = false
) {
  await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1536, height: 900 });
  await seedSettings(page, { mediaAutoLoad: false, isPeopleDrawer: false, messageLayout: layout });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...sender });
  await seedRoomOverviewState({ page, roomId, userId: sender.userId, viewMode: 'classic' });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
}

const row = (page: Page, eventId: string) => page.locator(`[data-message-id="${eventId}"]`).first();
const button = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true });
const cardFor = (scope: Locator, name: string) =>
  button(scope, `Download ${name}`).locator('xpath=ancestor::*[@data-file-actions]/../..');
const csvPeek = (card: Locator) =>
  card.getByRole('region', { name: CSV.name, exact: true }).getByRole('table');
const expectCsvPeek = async (card: Locator) => {
  const table = csvPeek(card);
  await expect(table.getByRole('columnheader', { name: 'id', exact: true })).toBeVisible();
  await expect(table.getByRole('cell', { name: '1', exact: true })).toBeVisible();
};
const widths = (cards: Locator) =>
  cards.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
const rem = (el: Element) =>
  parseFloat(getComputedStyle(el.ownerDocument.documentElement).fontSize);

const expectActionsClickable = async (target: Locator, card: Locator) => {
  await expect(target.locator('[data-message-toolbar]')).toBeVisible();
  await expect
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
};

function measureExpanded(el: Element, { bubble, narrow }: { bubble: boolean; narrow: boolean }) {
  const fold = el.closest('[data-message-fold]')!;
  const box = fold.parentElement!;
  const card = el.getBoundingClientRect();
  const header = el.querySelector('[data-file-actions]')!.parentElement!.getBoundingClientRect();
  const fontSize = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const bubbleCap = Math.min(40 * fontSize, box.parentElement!.getBoundingClientRect().width);
  return {
    cardFillsColumn: card.width === fold.getBoundingClientRect().width,
    headerFillsCard: header.left === card.left && header.right === card.right,
    bubbleAtCap: !bubble || box.getBoundingClientRect().width === bubbleCap,
    noOverflow:
      !narrow ||
      (card.right <= innerWidth &&
        card.left >= 0 &&
        fold.scrollWidth === fold.clientWidth &&
        document.documentElement.scrollWidth === innerWidth),
  };
}

const expectExpanded = (card: Locator, bubble: boolean, narrow = false) =>
  expect
    .poll(() => card.evaluate(measureExpanded, { bubble, narrow }))
    .toEqual({
      cardFillsColumn: true,
      headerFillsCard: true,
      bubbleAtCap: true,
      noOverflow: true,
    });

async function checkMixedCards(page: Page, layout: number, narrow = false) {
  const bubble = layout === 2;
  const { sender, roomId } = await newRoom();
  const csv = await sendFile(sender, roomId, CSV);
  const sheet = await sendFile(sender, roomId, SHEET);
  const json = await sendFile(sender, roomId, JSON_FILE);
  const submission = { id: 'sample-batch', version: 2, total: 3, role: 'attachment' };
  const part = (index: number) => ({
    [SUBMISSION_CONTENT_KEY]: { ...submission, index, more: index < 2 },
  });
  const [pdf, extraSheet, jsonl] = BATCH;
  const group = await sendFile(sender, roomId, pdf, part(0));
  await sendFile(sender, roomId, extraSheet, part(1));
  await sendFile(sender, roomId, jsonl, part(2));
  // Keep the target in scrollable history to also exercise the toolbar near the sticky header.
  if (!bubble) {
    for (let index = 0; index < 24; index += 1) {
      await sendRoomMessage(HOMESERVER, sender.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Note ${index}`,
      });
    }
  }
  await openRoom(page, sender, roomId, layout, narrow);

  const target = row(page, csv.eventId);
  const card = cardFor(target, CSV.name);
  const grouped = row(page, group.eventId);
  const siblings = cardFor(row(page, sheet.eventId), SHEET.name)
    .or(cardFor(row(page, json.eventId), JSON_FILE.name))
    .or(cardFor(grouped, jsonl.name))
    .or(grouped.locator('[data-attachment-file-group]'));
  const all = card.or(siblings);
  const preview = button(card, 'Preview');
  const hide = button(card, 'Hide preview');
  await expect(preview).toBeVisible({ timeout: 30_000 });
  const collapsedWidth = narrow
    ? (await widths(target.locator('[data-message-fold]')))[0]!
    : 29 * (await card.evaluate(rem));
  const expectCollapsed = async () => {
    await expect.poll(() => widths(all)).toEqual(Array<number>(5).fill(collapsedWidth));
    for (const name of [/^Download /, /^Copy Link:/]) {
      const edges = await all
        .getByRole('button', { name })
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().right));
      expect(edges).toHaveLength(6);
      expect(new Set(edges).size).toBe(1);
    }
  };
  await expectCollapsed();

  if (!bubble) {
    // The action buttons remain visible when the narrow row is tucked under the sticky header.
    await target.evaluate(
      (el, overlap) => {
        el.scrollIntoView({ block: 'start', behavior: 'instant' });
        el.closest('[data-message-scrollport]')!.scrollBy({ top: overlap, behavior: 'instant' });
      },
      narrow ? 16 : 0
    );
  }
  await preview.hover();
  await expectActionsClickable(target, card);

  if (bubble) {
    // Hold the real response so the card and header must fill the bubble even while loading.
    let intercepted = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      (url) => url.pathname.includes('/download/') && url.pathname.endsWith(`/${csv.mediaId}`),
      async (route) => {
        intercepted = true;
        await held;
        await route.continue();
      },
      { times: 1 }
    );
    try {
      await preview.click();
      await expect(card.locator('[aria-busy="true"]')).toBeVisible();
      await expect.poll(() => intercepted).toBe(true);
      await expectExpanded(card, true);
      await expectActionsClickable(target, card);
    } finally {
      release();
    }
  } else {
    await preview.click();
  }
  await expectCsvPeek(card);
  await expectExpanded(card, bubble, narrow);
  expect((await widths(card))[0]!).toBeGreaterThanOrEqual(collapsedWidth + (narrow ? 0 : 1));
  await expect.poll(() => widths(siblings)).toEqual(Array<number>(4).fill(collapsedWidth));
  await expectActionsClickable(target, card);
  await hide.click();
  await expect(csvPeek(card)).toHaveCount(0);
  await expectCollapsed();
  await preview.hover();
  await expectActionsClickable(target, card);
}

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(120_000);
});

for (const [label, layout, narrow] of [
  ['Classic', 0, false],
  ['Compact', 1, false],
  ['narrow Classic', 0, true],
] as const) {
  test(`mixed sent files line up and expand in ${label}`, ({ page }) =>
    checkMixedCards(page, layout, narrow));
}

test.describe('Bubble loading', () => {
  test.use({ serviceWorkers: 'block' });
  test('mixed sent files line up and expand in Bubble', ({ page }) => checkMixedCards(page, 2));
});

test('an own bubble keeps its collapsed card at the start of a wider caption', async ({ page }) => {
  const { sender, roomId } = await newRoom();
  const caption = 'Sample caption with enough text to be wider than the file card. '
    .repeat(3)
    .trim();
  const { eventId } = await sendFile(sender, roomId, CSV, { filename: CSV.name, body: caption });
  await openRoom(page, sender, roomId, 2);
  const target = row(page, eventId);
  const card = cardFor(target, CSV.name);
  const text = target.getByText(caption, { exact: true });
  await expect(text).toBeVisible();
  const collapsedWidth = 29 * (await card.evaluate(rem));
  await expect.poll(() => widths(card)).toEqual([collapsedWidth]);
  const textBox = (await text.boundingBox())!;
  expect(textBox.width).toBeGreaterThan(collapsedWidth);
  expect((await card.boundingBox())!.x).toBe(textBox.x);
  await button(card, 'Preview').click();
  await expectCsvPeek(card);
  await expectExpanded(card, true);
  expect((await widths(card))[0]!).toBeGreaterThan(collapsedWidth);
});
