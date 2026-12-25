import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createClient, EventType, MsgType, RelationType, type MatrixClient } from 'matrix-js-sdk';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, matrixFetch, postReadReceipt, sendRoomMessage } from '../helpers/matrix';

const PASSWORD = 'activity-gap-e2e-password';
const cases = [
  { encrypted: false, latestHeld: false },
  { encrypted: true, latestHeld: true },
  { encrypted: true, latestHeld: false },
];

test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });

for (const { encrypted, latestHeld } of cases) {
  test(`${encrypted ? 'encrypted' : 'clear'} mention outside sync, latest reply ${latestHeld ? 'inside' : 'outside'}`, async ({
    page,
  }) => {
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
    await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
    await page.goto('/activity/');
    const list = page.getByRole('navigation', { name: 'Activity', exact: true });
    const tab = (name: string) => list.getByRole('tab', { name, exact: true });
    const row = (root: string) =>
      list.locator(`[data-motion-row$=${JSON.stringify(root)}] [data-activity-row]`);
    await expect(list).toBeVisible();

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
        const content = {
          msgtype: MsgType.Text as const,
          body,
          ...(mention && { 'm.mentions': { user_ids: [reader.userId] } }),
          ...(root && {
            'm.relates_to': {
              rel_type: RelationType.Thread as const,
              event_id: root,
              is_falling_back: true,
              'm.in_reply_to': { event_id: root },
            },
          }),
        };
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
      await page.context().setOffline(true);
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
      await page.context().setOffline(false);
      await sync;
      const ids = timeline?.events.map((event) => event.event_id);
      expect(timeline?.limited).toBe(true);
      expect(ids).not.toContain(root);
      expect(ids).not.toContain(mention);
      expect(ids?.includes(latest)).toBe(latestHeld);

      await expect(row(root), 'unloaded unread mention before opening the room').toBeVisible({
        timeout: 25_000,
      });
      await tab('All').click();
      await expect(row(root)).toBeVisible();
      await tab('Mentions').click();
      // The API login is a separate device from the browser login above.
      await postReadReceipt(HOMESERVER, reader.accessToken, roomId, latest, root);
      await expect(row(root)).toBeHidden({ timeout: 25_000 });
      await expect(page).toHaveURL(/\/activity\/$/);
    } finally {
      sender?.stopClient();
    }
  });
}
