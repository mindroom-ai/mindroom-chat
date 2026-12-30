import { randomUUID } from 'node:crypto';
import { expect, test, type Response } from '@playwright/test';
import { createClient, EventType, MsgType } from 'matrix-js-sdk';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { replyRow } from '../helpers/encryptedThreads';
import { joinRoom, matrixFetch, threadRelation } from '../helpers/matrix';

const ROOT = 'Plan the paper lantern workshop';
const REPLIES = 80;
const historyBody = (index: number) => `Workshop note ${index}: the paper samples are ready.`;
const LIVE = 'The lantern frames have arrived.';
const DEPTH_ERROR = /Maximum update depth|Minified React error #185\b|react\.dev\/errors\/185\b/i;
const discard = () => undefined;
const logger = {
  debug: discard,
  error: discard,
  info: discard,
  log: discard,
  trace: discard,
  warn: discard,
  getChild() {
    return this;
  },
};

type DepthWindow = Window & {
  __MINDROOM_REACT_UPDATE_DEPTH__?: (depth: number) => void;
  __e2eReactMaxDepth?: number;
};
type WireEvent = {
  event_id: string;
  type: string;
  content: { algorithm?: string; ciphertext?: string; session_id?: string; body?: string };
};
type Timeline = { limited?: boolean; events: { event_id: string }[] };
type Sync = { rooms?: { join?: Record<string, { timeline?: Timeline }> } };

test.describe.configure({ timeout: 120_000 });
test.use({
  viewport: { width: 1440, height: 900 },
  serviceWorkers: 'block',
  trace: 'off',
  screenshot: 'off',
  video: 'off',
});

for (const entry of ['room', 'All Threads'] as const) {
  test(`opens and reopens a busy encrypted thread from ${entry}`, async ({ page }) => {
    test.skip(!(await disposableHomeserverIsUp()), 'Requires disposable Tuwunel');
    const suffix = randomUUID().slice(0, 12);
    const register = (role: string) =>
      registerDisposableUser(`thread_depth_${role}_${suffix}`, 'thread-depth-e2e-password');
    const [reader, { userId, accessToken }] = await Promise.all([
      register('reader'),
      register('writer'),
    ]);
    const roomId = await createRoom(HOMESERVER, accessToken, {
      name: 'Lantern workshop',
      invite: [reader.userId],
      encrypted: true,
    });
    await joinRoom(HOMESERVER, reader.accessToken, roomId);
    await loginWithPassword(page, { homeserver: HOMESERVER, ...reader, showToolCalls: false });
    await page.addInitScript(() => {
      if (window !== window.top) return;
      const target = window as DepthWindow;
      target.__e2eReactMaxDepth = 0;
      target.__MINDROOM_REACT_UPDATE_DEPTH__ = (depth) => {
        if (Number.isSafeInteger(depth) && depth >= 48)
          target.__e2eReactMaxDepth = Math.max(target.__e2eReactMaxDepth ?? 0, depth);
      };
    });
    let depthError = false;
    const flag = (message: string) => {
      depthError ||= DEPTH_ERROR.test(message);
    };
    page.on('pageerror', (error) => flag(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') flag(message.text());
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}/`);

    const { device_id: deviceId } = await matrixFetch<{ device_id: string }>(
      HOMESERVER,
      '/account/whoami',
      { accessToken }
    );
    const sender = createClient({ baseUrl: HOMESERVER, userId, accessToken, deviceId, logger });
    const send = async (body: string, root?: string) => {
      const { event_id } = await sender.sendEvent(roomId, root ?? null, EventType.RoomMessage, {
        msgtype: MsgType.Text,
        body,
        ...(root && threadRelation(root)),
      });
      return event_id;
    };

    try {
      await sender.initRustCrypto({ useIndexedDB: false });
      await sender.startClient();
      await expect.poll(() => sender.isInitialSyncComplete()).toBe(true);
      const root = await send(ROOT);
      const room = page.getByTestId('room-virtual-inner');
      // The readable root proves the reader has the session key before history is sent.
      await expect(room.getByText(ROOT, { exact: true })).toBeVisible({ timeout: 30_000 });
      await page.getByRole('button', { name: 'Home', exact: true }).click();
      await expect(page).toHaveURL(/\/home\/$/);
      await page.context().setOffline(true);
      const replies: string[] = [];
      for (let index = 1; index <= REPLIES; index += 1) {
        // eslint-disable-next-line no-await-in-loop -- preserve arrival order
        replies.push(await send(historyBody(index), root));
      }
      const latest = replies.at(-1)!;

      const api = `/rooms/${encodeURIComponent(roomId)}`;
      const rootPath = encodeURIComponent(root);
      const auth = { accessToken: reader.accessToken };
      const rootWire = await matrixFetch<WireEvent>(HOMESERVER, `${api}/event/${rootPath}`, auth);
      const { chunk } = await matrixFetch<{ chunk: WireEvent[] }>(
        HOMESERVER,
        `${api}/relations/${rootPath}/m.thread?limit=100`,
        { ...auth, apiVersion: 'v1' }
      );
      const expected = new Set([root, ...replies]);
      const sameSession = [rootWire, ...chunk].every(
        ({ event_id, type, content }) =>
          expected.delete(event_id) &&
          type === 'm.room.encrypted' &&
          content.algorithm === 'm.megolm.v1.aes-sha2' &&
          !!content.ciphertext &&
          !!content.session_id &&
          content.session_id === rootWire.content.session_id &&
          content.body === undefined
      );
      expect(sameSession && expected.size === 0, 'all history uses the warm Megolm session').toBe(
        true
      );

      const containsLatest = async (response: Response) => {
        if (!response.ok() || !new URL(response.url()).pathname.endsWith('/sync')) return false;
        const sync = (await response.json().catch(() => undefined)) as Sync | undefined;
        const timeline = sync?.rooms?.join?.[roomId]?.timeline;
        const ids = timeline?.events.map(({ event_id }) => event_id);
        if (!ids?.includes(latest)) return false;
        expect(timeline?.limited && !ids.includes(replies[0]!), 'reconnect leaves a sync gap').toBe(
          true
        );
        return true;
      };
      await Promise.all([
        page.waitForResponse(containsLatest, { timeout: 40_000 }),
        page.context().setOffline(false),
      ]);

      const fromRoom = entry === 'room';
      const home = page.getByRole('navigation', { name: 'Home', exact: true });
      const section = fromRoom
        ? home.locator(`[data-room-id=${JSON.stringify(roomId)}]`).getByRole('link')
        : home.getByRole('link', { name: 'All threads', exact: true });
      const opener = (fromRoom ? room : page.locator('[data-space-threads-list]')).locator(
        `button[data-thread-root-id=${JSON.stringify(root)}]`
      );
      const thread = page.getByTestId('thread-column');
      const rows = thread.locator('[data-timeline-rows][data-thread-count]');
      const expectReply = async (id: string, body: string) => {
        const message = rows.locator(replyRow(page, id)).getByText(body, { exact: true });
        await expect(message).toBeVisible({ timeout: 25_000 });
        await expect(message).toBeInViewport();
      };
      const open = async () => {
        await expect(opener).toBeVisible({ timeout: 25_000 });
        await opener.click();
        await expect(page).toHaveURL((url) => url.searchParams.get('threadId') === root);
        await expect(rows).toHaveAttribute('data-thread-count', String(REPLIES + 1), {
          timeout: 25_000,
        });
        await expectReply(latest, historyBody(REPLIES));
      };
      await section.click();
      await open();
      await thread
        .locator('[data-thread-context-banner]')
        .getByRole('button', { name: 'Back', exact: true })
        .click();
      await expect(thread).toBeHidden();
      await open();
      await expectReply(await send(LIVE, root), LIVE);

      const maxDepth = await page.evaluate(() => (window as DepthWindow).__e2eReactMaxDepth);
      expect(maxDepth, 'maximum React update depth (0 if no sample reached 48)').toBeLessThan(51);
      expect(depthError, 'React #185 or maximum update depth error').toBe(false);
    } finally {
      sender.stopClient();
    }
  });
}
