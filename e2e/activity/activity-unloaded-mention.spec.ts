import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createClient, EventType, MsgType, RelationType, type MatrixClient } from 'matrix-js-sdk';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  joinRoom,
  matrixFetch,
  postReadReceipt,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';
import { deferred, settlePaint } from '../helpers/threadHistory';

const PASSWORD = 'activity-gap-e2e-password';
const HISTORY_MARKER = 'Before the reader’s read point';
const cases = [
  { encrypted: false, latestHeld: false },
  { encrypted: true, latestHeld: true },
  { encrypted: true, latestHeld: false },
  // On reconnect the server counts this thread before the room history page registers it.
  { encrypted: true, latestHeld: false, roomOpen: true },
];

test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });

const messageContent = (body: string, root?: string, mentionedUser?: string) => ({
  msgtype: MsgType.Text as const,
  body,
  ...(mentionedUser && { 'm.mentions': { user_ids: [mentionedUser] } }),
  ...(root && {
    'm.relates_to': {
      rel_type: RelationType.Thread as const,
      event_id: root,
      is_falling_back: true,
      'm.in_reply_to': { event_id: root },
    },
  }),
});

const createFixture = async (encrypted = false) => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
  const token = randomUUID().slice(0, 12);
  const account = (role: string) => registerDisposableUser(`activity_${role}_${token}`, PASSWORD);
  const [reader, writer] = await Promise.all([account('reader'), account('writer')]);
  const roomId = await createRoom(HOMESERVER, writer.accessToken, {
    name: `Activity gap ${token}`,
    invite: [reader.userId],
    encrypted,
  });
  await joinRoom(HOMESERVER, reader.accessToken, roomId);
  return { reader, writer, roomId };
};

const openActivity = async (page: Page) => {
  await page.goto('/activity/');
  const list = page.getByRole('navigation', { name: 'Activity', exact: true });
  const tab = (name: string) => list.getByRole('tab', { name, exact: true });
  const threadColumn = page
    .getByTestId('thread-column')
    .or(page.getByTestId('second-thread-panel'));
  const row = (root: string) =>
    list.locator(`[data-motion-row$=${JSON.stringify(root)}] [data-activity-row]`);
  await expect(list).toBeVisible();
  return { tab, threadColumn, row };
};

for (const { encrypted, latestHeld, roomOpen } of cases) {
  test(`${encrypted ? 'encrypted' : 'clear'} mention outside sync, latest reply ${latestHeld ? 'inside' : 'outside'}${roomOpen ? ' with the room open on reconnect' : ''}`, async ({
    page,
  }) => {
    const { reader, writer, roomId } = await createFixture(encrypted);
    const releaseReader = deferred<void>();
    let readerRequested = false;
    if (roomOpen) {
      await page.route(
        /(?:\/assets\/threadMentionRecovery-[^/?]+\.js|\/src\/app\/matrix\/client\/threadMentionRecovery\.ts)(?:\?.*)?$/,
        async (route) => {
          readerRequested = true;
          await releaseReader.promise;
          await route.continue();
        }
      );
    }
    await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
    if (roomOpen) await seedRoomOverviewState({ page, roomId, userId: reader.userId });
    const { tab, threadColumn, row } = await openActivity(page);
    const roomUrl = (url: URL) =>
      decodeURIComponent(url.pathname).replace(/\/$/, '') === `/home/${roomId}` && !url.search;

    let sender: MatrixClient | undefined;
    try {
      if (encrypted) {
        const { device_id: deviceId } = await matrixFetch<{ device_id: string }>(
          HOMESERVER,
          '/account/whoami',
          { accessToken: writer.accessToken }
        );
        sender = createClient({ baseUrl: HOMESERVER, ...writer, deviceId });
        await sender.initRustCrypto({ useIndexedDB: false });
        await sender.startClient();
        await expect.poll(() => sender?.isInitialSyncComplete()).toBe(true);
      }
      const send = async (body: string, root?: string, mention = false) => {
        const content = messageContent(body, root, mention ? reader.userId : undefined);
        if (!sender) return sendRoomMessage(HOMESERVER, writer.accessToken, roomId, content);
        return (await sender.sendEvent(roomId, root ?? null, EventType.RoomMessage, content))
          .event_id;
      };
      await tab('Mentions').click();
      if (encrypted) {
        // Seeing a live mention proves the browser already has the writer's session key.
        const warm = await send('Warm-up thread');
        const reply = await send('Warm-up mention', warm, true);
        await expect(row(warm)).toBeVisible({ timeout: 30_000 });
        await postReadReceipt(HOMESERVER, reader.accessToken, roomId, reply, warm);
        await expect(row(warm)).toBeHidden({ timeout: 30_000 });
      }
      if (roomOpen) {
        await page.getByRole('button', { name: 'Home', exact: true }).click();
        await page
          .getByRole('navigation', { name: 'Home', exact: true })
          .locator(`[data-room-id=${JSON.stringify(roomId)}]`)
          .getByRole('link')
          .click();
        await expect(page).toHaveURL(roomUrl);
        await expect(threadColumn).toBeHidden();
        expect(readerRequested, 'the lazy reader was not needed before going offline').toBe(false);
        await expect(page.getByTestId('room-virtual-inner')).toBeVisible();
      }
      await page.context().setOffline(true);
      let boundary: { older: string; readPoint: string } | undefined;
      if (roomOpen) {
        // The earlier unthreaded receipt is the read boundary for the unloaded thread.
        const older = await send(HISTORY_MARKER);
        const readPoint = await send('Reader read point');
        await postReadReceipt(HOMESERVER, reader.accessToken, roomId, readPoint);
        boundary = { older, readPoint };
      }
      const root = await send('Thread with an earlier mention');
      const mention = await send('Earlier reply mentioning the reader', root, true);
      await send('Follow-up without a mention', root);
      const fillers = async () => {
        for (let i = 0; i < 25; i += 1) {
          // eslint-disable-next-line no-await-in-loop -- preserve order in the sync window
          await send(`Unrelated message ${i}`);
        }
      };
      if (latestHeld) await fillers();
      const latest = await send('Latest reply without a mention', root);
      if (!latestHeld) await fillers();
      const fence = await send('End of fixture');
      let timeline: { limited?: boolean; events: { event_id: string }[] } | undefined;
      const sync = page.waitForResponse(
        async (response) => {
          if (!response.ok() || !new URL(response.url()).pathname.endsWith('/sync')) return false;
          const candidate = (await response.json()).rooms?.join?.[roomId]
            ?.timeline as typeof timeline;
          if (!candidate?.events.some((event) => event.event_id === fence)) return false;
          timeline = candidate;
          return true;
        },
        { timeout: 50_000 }
      );
      const history =
        boundary &&
        page.waitForResponse(
          async (response) => {
            const url = new URL(response.url());
            if (
              !response.ok() ||
              !decodeURIComponent(url.pathname).endsWith(`/rooms/${roomId}/messages`) ||
              url.searchParams.get('dir') !== 'b'
            )
              return false;
            const { chunk } = (await response.json()) as { chunk: { event_id: string }[] };
            return chunk.some((event) => event.event_id === boundary.readPoint);
          },
          { timeout: 25_000 }
        );
      await page.context().setOffline(false);
      await sync;
      const ids = timeline?.events.map((event) => event.event_id);
      expect(timeline?.limited).toBe(true);
      expect(ids).not.toContain(root);
      expect(ids).not.toContain(mention);
      expect(ids?.includes(latest)).toBe(latestHeld);

      if (history && boundary) {
        expect(ids).not.toContain(boundary.readPoint);
        expect(ids).not.toContain(boundary.older);
        const response = await history;
        const { chunk } = (await response.json()) as { chunk: { event_id: string }[] };
        expect(chunk.map((event) => event.event_id)).toContain(boundary.older);
        expect(await response.finished()).toBeNull();
        // No scrolling: the open room pages on reconnect, while the Vite reader chunk is held.
        await expect.poll(() => readerRequested, { timeout: 10_000 }).toBe(true);
        await expect(
          page.getByTestId('room-virtual-inner').getByText(HISTORY_MARKER, { exact: true })
        ).toBeAttached();
        await settlePaint(page);
        releaseReader.resolve();
        await expect(page).toHaveURL(roomUrl);
        await expect(threadColumn).toBeHidden();
        const bell = page.getByRole('button', { name: /^Activity(?:,|$)/ });
        await bell.click();
        await expect(page.getByRole('dialog', { name: 'Activity' })).toBeVisible();
        await bell.click();
        await expect(page).toHaveURL(/\/activity\/?$/);
        await tab('Mentions').click();
      }
      await expect(row(root), 'unloaded unread mention without opening the thread').toBeVisible({
        timeout: 25_000,
      });
      await expect(row(root)).toHaveAttribute('data-activity-row', 'mention');
      await expect(row(root).locator('button b')).toBeVisible();
      await tab('All').click();
      await expect(row(root)).toBeVisible();
      await tab('Mentions').click();
      // The API login is a separate device from the browser login above.
      await postReadReceipt(HOMESERVER, reader.accessToken, roomId, latest, root);
      await expect(row(root)).toBeHidden({ timeout: 25_000 });
      await expect(page).toHaveURL(/\/activity\/?$/);
      await expect(threadColumn).toBeHidden();
    } finally {
      releaseReader.resolve();
      sender?.stopClient();
    }
  });
}

test('shows a clear mention outside the newest 30 threads after reload', async ({ page }) => {
  const { reader, writer, roomId } = await createFixture();
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  const { tab, row, threadColumn } = await openActivity(page);
  await tab('Mentions').click();
  const send = (body: string, root?: string, mentionedUser?: string) =>
    sendRoomMessage(
      HOMESERVER,
      writer.accessToken,
      roomId,
      messageContent(body, root, mentionedUser)
    );
  const root = await send('Library volunteer schedule');
  const mention = await send('Can you cover the Saturday shift?', root, reader.userId);
  const followUp = await send('The library opens at ten.', root);
  await expect(row(root)).toBeVisible();
  for (let i = 0; i < 40; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- keep the original thread oldest
    const newer = await send(`Newer thread ${i}`);
    // eslint-disable-next-line no-await-in-loop -- register each root as a thread
    await send('No mention here', newer);
  }
  const first = await matrixFetch<{ chunk: { event_id: string }[] }>(
    HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/threads?dir=b&limit=30&include=all`,
    { accessToken: reader.accessToken, apiVersion: 'v1' }
  );
  expect(first.chunk).toHaveLength(30);
  expect(first.chunk.map((event) => event.event_id)).not.toContain(root);

  await page.reload();
  await tab('Mentions').click();
  const fence = deferred<string>();
  const sync = page.waitForResponse(
    async (response) => {
      if (!response.ok() || !new URL(response.url()).pathname.endsWith('/sync')) return false;
      const joined = (await response.json()).rooms?.join?.[roomId] as
        | {
            timeline?: { events: { event_id: string }[] };
            unread_thread_notifications?: Record<string, { highlight_count?: number }>;
          }
        | undefined;
      const ids = joined?.timeline?.events.map((event) => event.event_id);
      if (!ids?.includes(await fence.promise)) return false;
      expect(ids).not.toContain(root);
      expect(ids).not.toContain(mention);
      expect(ids).not.toContain(followUp);
      expect(joined?.unread_thread_notifications?.[root]?.highlight_count).toBe(1);
      return true;
    },
    { timeout: 50_000 }
  );
  fence.resolve(await send('The front desk has the updated calendar.'));
  await sync;
  await expect(row(root), 'the server-highlighted thread appears without being opened').toBeVisible(
    {
      timeout: 25_000,
    }
  );
  await expect(row(root)).toHaveAttribute('data-activity-row', 'mention');
  await expect(threadColumn).toBeHidden();
});
