import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createPrivateRoom,
  redactEvent,
  seedRoomOverviewState,
  sendReaction,
  sendRoomMessage,
  setAccountData,
} from '../helpers/matrix';
import { setRoomCompact } from '../helpers/roomViewSwitch';
import { openMessageMenu } from '../helpers/messageMenu';
import { serveBuild } from '../helpers/staticBuildServer';

const KEY = 'org.example.source_id';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
);
const PLUGIN = resolve('src/app/plugins/__fixtures__/example-plugin');
let build: string | undefined;

test.use({
  viewport: { width: 1440, height: 900 },
  reducedMotion: 'reduce',
  serviceWorkers: 'block',
  video: 'off',
});
test.beforeAll(async () => {
  if (!(await disposableHomeserverIsUp())) return;
  test.setTimeout(5 * 60_000);
  build = mkdtempSync(join(tmpdir(), 'mindroom-related-attachments-'));
  const result = spawnSync('npx', ['vite', 'build', '--outDir', build, '--emptyOutDir'], {
    env: { ...process.env, MINDROOM_CLIENT_PLUGINS: PLUGIN },
    encoding: 'utf8',
    timeout: 4 * 60_000,
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout).slice(-3000));
});
test.afterAll(() => {
  if (build) rmSync(build, { recursive: true, force: true });
});

const normalizeTimes = (value: unknown, timestamps: ReadonlyMap<string, number>): void => {
  if (Array.isArray(value)) value.forEach((item: unknown) => normalizeTimes(item, timestamps));
  else if (value && typeof value === 'object') {
    const entry = value as Record<string, unknown>;
    const ts = typeof entry.event_id === 'string' ? timestamps.get(entry.event_id) : undefined;
    if (ts !== undefined && 'origin_server_ts' in entry) entry.origin_server_ts = ts;
    Object.values(entry).forEach((child) => normalizeTimes(child, timestamps));
  }
};

// All events and media come from the homeserver. Align only seeded timestamps, including copies
// nested in thread summaries. Wait for the send result so a concurrent sync cannot miss a late ID.
const seedRelatedAttachments = async (page: Page) => {
  const user = await registerDisposableUser(
    `related_${Date.now().toString(36)}`,
    'related-attachments-test'
  );
  const { accessToken } = user;
  const roomId = await createPrivateRoom(HOMESERVER, accessToken, { name: 'Harbor survey' });
  const up = await fetch(`${HOMESERVER}/_matrix/media/v3/upload?filename=survey.png`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'image/png' },
    body: png,
  });
  expect(up.ok).toBe(true);
  const { content_uri: url } = (await up.json()) as { content_uri: string };
  const timestamps = new Map<string, number>();
  let pending: Promise<string> | undefined;
  const base = Date.now();
  const send = (content: Record<string, unknown>, offset: number) => {
    pending = sendRoomMessage(HOMESERVER, accessToken, roomId, content).then((id) => {
      timestamps.set(id, base + offset);
      return id;
    });
    return pending;
  };
  const text = (body: string) => ({ msgtype: 'm.text', body });
  const image = (body: string) => ({
    msgtype: 'm.image',
    body,
    url,
    info: { mimetype: 'image/png', w: 1, h: 1, size: png.length },
  });
  const east = await send({ ...image('east.png'), [KEY]: 'survey' }, 100);
  const unrelated = await send(text('Independent room message'), 200);
  const root = await send({ ...text('Harbor survey images'), [KEY]: 'survey' }, 100);
  const thread = {
    rel_type: 'm.thread',
    event_id: root,
    is_falling_back: true,
    'm.in_reply_to': { event_id: root },
  };
  const sendReply = (content: Record<string, unknown>, offset: number) =>
    send({ ...content, 'm.relates_to': thread }, offset);
  // Thread rows sort by time, not root first. Put this reply first regardless of its event ID.
  const quote = await send(
    { ...text('Quoted survey'), 'm.relates_to': { ...thread, is_falling_back: false } },
    99
  );
  const chart = await sendReply({ ...image('chart.png'), [KEY]: 'answer' }, 400);
  const answer = await sendReply({ ...text('Survey answer with charts'), [KEY]: 'answer' }, 400);
  const detail = await sendReply({ ...image('detail.png'), [KEY]: 'answer' }, 400);
  await page.route(
    (url) => url.origin === HOMESERVER && /\/(sync|rooms\/)/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch({ timeout: 90_000 });
      if (!response.ok()) return route.fulfill({ response });
      const json: unknown = await response.json();
      await pending;
      normalizeTimes(json, timestamps);
      await route.fulfill({ response, json });
    }
  );
  return {
    user,
    roomId,
    root,
    east,
    unrelated,
    answer,
    chart,
    detail,
    quote,
    sendWest: () => send({ ...image('west.png'), [KEY]: 'survey' }, 100),
  };
};

test('related media stays on its text in the room and thread while the plugin is enabled', async ({
  browser,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable Tuwunel at ${HOMESERVER}`);
  test.setTimeout(120_000);
  const server = await serveBuild(build!);
  const context = await browser.newContext({
    baseURL: server.origin,
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  try {
    const seed = await seedRelatedAttachments(page);
    const { user, roomId, root, east, unrelated, answer, chart, detail, quote, sendWest } = seed;
    const path = `/home/${encodeURIComponent(roomId)}`;
    await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
    await seedRoomOverviewState({ page, roomId, userId: user.userId, viewMode: 'threaded' });
    await page.goto(path);
    const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
    const rootRow = row(root);
    const photo = (owner: Locator, name: string) => owner.getByRole('img', { name, exact: true });
    const chip = rootRow.locator(`[data-thread-root-id="${root}"]`);
    await expect(photo(rootRow, 'east.png')).toBeVisible({ timeout: 45_000 });
    await expect(row(east)).toHaveCount(0);
    await expect(row(unrelated)).toBeVisible();
    // Only loaded replies can fold. Open the thread to load its tail before asserting counts.
    await chip.click();
    await expect(photo(rootRow, 'east.png')).toBeVisible();
    await expect(photo(row(answer), 'chart.png')).toBeVisible();
    await expect(photo(row(answer), 'detail.png')).toBeVisible();
    await expect(row(chart)).toHaveCount(0);
    await expect(row(detail)).toHaveCount(0);

    const west = await sendWest();
    await expect(photo(rootRow, 'west.png')).toBeVisible();
    await expect(row(west)).toHaveCount(0);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const copyWest = rootRow.getByRole('button', { name: 'Copy Link: west.png', exact: true });
    await photo(rootRow, 'west.png').hover();
    await expect(copyWest).toBeVisible();
    await copyWest.click();
    await expect
      .poll(() =>
        page.evaluate(async () => decodeURIComponent(await navigator.clipboard.readText()))
      )
      .toContain(west);
    const checkGallery = async () => {
      await photo(rootRow, 'east.png').click();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: 'Next image', exact: true })
        .click();
      await page
        .getByRole('dialog', { name: 'west.png', exact: true })
        .getByRole('button', { name: 'Close', exact: true })
        .click();
    };
    await checkGallery();

    const reaction = await sendReaction(HOMESERVER, user.accessToken, roomId, west, '👍');
    await expect(photo(rootRow, 'west.png')).toHaveCount(0);
    await expect(photo(rootRow, 'east.png')).toBeVisible();
    await expect(row(west)).toHaveCount(0);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(row(west)).toBeVisible();
    await expect(chip.getByText('2 replies', { exact: true })).toBeVisible();
    await chip.click();
    await expect(photo(rootRow, 'west.png')).toHaveCount(0);
    await redactEvent(HOMESERVER, user.accessToken, roomId, reaction, 'Remove reaction');
    await expect(photo(rootRow, 'west.png')).toBeVisible();
    const photoFork = await sendRoomMessage(HOMESERVER, user.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'A conversation about the west photo',
      'io.mindroom.fork': { thread_id: west, event_id: west },
    });
    await expect(photo(rootRow, 'west.png')).toHaveCount(0);
    await expect(photo(rootRow, 'east.png')).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(row(west)).toBeVisible();
    await chip.click();
    await redactEvent(HOMESERVER, user.accessToken, roomId, photoFork, 'Remove photo fork');
    await expect(photo(rootRow, 'west.png')).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();

    const fork = await sendRoomMessage(HOMESERVER, user.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Follow up on the detail photo',
      'io.mindroom.fork': { thread_id: root, event_id: detail },
    });
    await expect(chip.getByText('3 replies', { exact: true })).toBeVisible();
    await chip.click();
    await expect(row(detail)).toBeVisible();
    await expect(photo(row(answer), 'chart.png')).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await setRoomCompact(page, true);
    const card = page.locator(`[data-compact-room-view] button[data-thread-root-id="${root}"]`);
    await expect(card.getByTitle('3 msgs')).toBeVisible();
    await redactEvent(HOMESERVER, user.accessToken, roomId, fork, 'Remove fork');
    await expect(card.getByTitle('2 msgs')).toBeVisible();
    await expect(card.locator('[data-compact-card-preview]')).toContainText(
      'Survey answer with charts'
    );
    const replyReaction = await sendReaction(HOMESERVER, user.accessToken, roomId, detail, '👍');
    await expect(card.getByTitle('3 msgs')).toBeVisible();
    await redactEvent(HOMESERVER, user.accessToken, roomId, replyReaction, 'Remove reaction');
    await expect(card.getByTitle('2 msgs')).toBeVisible();
    const preferExample = (enabled: boolean) =>
      setAccountData(HOMESERVER, user.accessToken, user.userId, 'io.mindroom.settings', {
        disabledPlugins: enabled ? [] : ['example'],
      });
    await preferExample(false);
    await expect(card.getByTitle('4 msgs')).toBeVisible();
    await preferExample(true);
    await expect(card.getByTitle('2 msgs')).toBeVisible();
    const header = page
      .getByRole('banner')
      .filter({ has: page.getByRole('heading', { name: 'Harbor survey', exact: true }) });
    await header.getByRole('button', { name: 'More Options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Jump to Time' }).click();
    const jump = page.getByRole('dialog', { name: 'Jump to Time' });
    await jump.getByRole('button', { name: 'Beginning', exact: true }).click();
    await jump.getByRole('button', { name: 'Open Timeline', exact: true }).click();
    await expect(row(quote)).toBeVisible();
    await expect(photo(rootRow, 'west.png')).toBeVisible();
    await checkGallery();
    await expect(photo(row(answer), 'chart.png')).toBeVisible();
    const classicFork = await sendRoomMessage(HOMESERVER, user.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Discuss the detail photo',
      'io.mindroom.fork': { thread_id: root, event_id: detail },
    });
    await expect(row(detail)).toBeVisible();
    await expect(row(chart)).toHaveCount(0);
    await redactEvent(HOMESERVER, user.accessToken, roomId, classicFork, 'Remove Classic fork');
    await expect(row(detail)).toHaveCount(0);
    await expect(photo(row(answer), 'detail.png')).toBeVisible();

    // Jump to Time stores Classic mode. Return to Threads for the badge baseline.
    await setRoomCompact(page, true);
    await setRoomCompact(page, false);
    await page.goto(`${path}?plugins=off`);
    await expect(row(east)).toBeVisible();
    await expect(photo(rootRow, 'east.png')).toHaveCount(0);
    await expect(chip.getByText('4 replies', { exact: true })).toBeVisible();
    let enabled = false;
    await page.route(
      (url) => url.origin === server.origin && url.pathname === '/config.json',
      async (route) => {
        const response = await route.fetch();
        const config = (await response.json()) as Record<string, unknown>;
        await route.fulfill({ response, json: { ...config, plugins: { example: { enabled } } } });
      }
    );
    await page.goto(path);
    await expect(row(east)).toBeVisible();
    await expect(photo(rootRow, 'east.png')).toHaveCount(0);
    enabled = true;
    await page.reload();
    await expect(photo(rootRow, 'east.png')).toBeVisible();

    await rootRow.hover();
    await rootRow.getByRole('button', { name: 'Edit Message', exact: true }).click();
    const editor = rootRow.getByRole('textbox', { name: 'Edit Message', exact: true });
    const updated = 'Updated harbor survey';
    await expect(editor).toBeFocused();
    await editor.fill(updated);
    await expect(editor).toHaveText(updated);
    await Promise.all([
      page.waitForResponse(
        (response) =>
          response.ok() &&
          response.request().method() === 'PUT' &&
          decodeURIComponent(new URL(response.url()).pathname).includes(
            `/rooms/${roomId}/send/m.room.message/`
          )
      ),
      rootRow.getByRole('button', { name: 'Save', exact: true }).click(),
    ]);
    await expect(editor).toHaveCount(0);
    await expect(rootRow.getByText(updated)).toBeVisible();
    await expect(photo(rootRow, 'east.png')).toBeVisible();
    await openMessageMenu(page, rootRow, updated, false);
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click({ timeout: 10_000 });
    const dialog = page.getByRole('dialog', { name: 'Delete Message', exact: true });
    await expect(dialog).toContainText('Are you sure that you want to delete this message?');
    const deleted = page.waitForResponse(
      (response) => response.ok() && response.url().includes(`/redact/${encodeURIComponent(root)}/`)
    );
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await deleted;
    await expect(row(east)).toBeVisible();
    await expect(row(west)).toBeVisible();
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
    await server.close();
  }
});
