import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword, waitForLoggedInShell } from '../helpers/auth';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as hs,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { createPrivateRoom, joinRoom, matrixFetch } from '../helpers/matrix';

test.use({ video: 'off', trace: 'off', serviceWorkers: 'block' });
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'ignoreErrors' }));

test('an ignored incoming ring stays quiet when sync replays it after reload', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Requires a disposable Matrix homeserver');
  const suffix = randomUUID().slice(0, 8);
  const password = 'synthetic-ring-test-password';
  const caller = await registerDisposableUser(`maya_${suffix}`, password);
  const listener = await registerDisposableUser(`rowan_${suffix}`, password);
  const send = (path: string, body: object) =>
    matrixFetch<{ event_id: string }>(hs, path, {
      accessToken: caller.accessToken,
      method: 'PUT',
      body: JSON.stringify(body),
    });
  await send(`/profile/${encodeURIComponent(caller.userId)}/displayname`, {
    displayname: 'Maya Rivers',
  });
  const roomId = await createPrivateRoom(hs, caller.accessToken, {
    name: 'Studio planning',
    invite: [listener.userId],
  });
  await joinRoom(hs, listener.accessToken, roomId);
  const { device_id: deviceId } = await matrixFetch<{ device_id: string }>(hs, '/account/whoami', {
    accessToken: caller.accessToken,
  });
  const room = `/rooms/${encodeURIComponent(roomId)}`;
  const membershipKey = encodeURIComponent(`_${caller.userId}_${deviceId}_m.call`);
  // Only state and ring events are sent. No RTC service, media or device permissions are used.
  const { event_id: parent } = await send(
    `${room}/state/org.matrix.msc3401.call.member/${membershipKey}`,
    {
      application: 'm.call',
      call_id: '',
      scope: 'm.room',
      device_id: deviceId,
      expires: 120_000,
      focus_active: { type: 'livekit', focus_selection: 'oldest_membership' },
      foci_preferred: [],
    }
  );
  const sendRing = () =>
    send(`${room}/send/org.matrix.msc4075.rtc.notification/${randomUUID()}`, {
      notification_type: 'ring',
      'm.mentions': { user_ids: [listener.userId] },
      'm.relates_to': { rel_type: 'm.reference', event_id: parent },
      sender_ts: Date.now(),
      lifetime: 30_000,
    });

  await page
    .context()
    .route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
    );
  await seedSettings(page, {
    isNotificationSounds: true,
    showNotifications: true,
    themeId: 'light-theme',
  });
  await page.addInitScript(() => {
    const alerts = { cards: 0, notes: 0, notifications: 0 };
    Object.defineProperty(window, 'ringAlerts', { value: alerts });
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (
            node instanceof Element &&
            (node.matches('[data-incoming-call]') || node.querySelector('[data-incoming-call]'))
          ) {
            alerts.cards += 1;
          }
        }
      }
    }).observe(document, { childList: true, subtree: true });
    document.hasFocus = () => false;
    Object.defineProperty(window, 'Notification', {
      value: class {
        static permission = 'granted';
        constructor() {
          alerts.notifications += 1;
        }
        close() {}
      },
    });
    OscillatorNode.prototype.start = () => {
      alerts.notes += 1;
    };
    OscillatorNode.prototype.stop = () => undefined;
  });
  const alerts = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            ringAlerts: { cards: number; notes: number; notifications: number };
          }
        ).ringAlerts
    );

  let since: string | null = null;
  let replay: { since: string; id: string } | undefined;
  let replayBatch: string | undefined;
  let consumedReplay = false;
  let replayedId: string | undefined;
  await page.route('**/_matrix/client/v3/sync?**', async (route) => {
    const url = new URL(route.request().url());
    since = url.searchParams.get('since');
    if (replayBatch && since === replayBatch) consumedReplay = true;
    if (!since || !replay) return route.continue();
    const requestedReplay = replay;
    replay = undefined;
    url.searchParams.set('since', requestedReplay.since);
    const response = await route.fetch({ url: url.href });
    const body = (await response.json()) as {
      next_batch: string;
      rooms?: { join?: Record<string, { timeline?: { events: { event_id: string }[] } }> };
    };
    replayBatch = body.next_batch;
    replayedId = body.rooms?.join?.[roomId]?.timeline?.events.find(
      (event) => event.event_id === requestedReplay.id
    )?.event_id;
    return route.fulfill({ response });
  });

  await loginWithPassword(page, { homeserver: hs, username: listener.username, password });
  await expect.poll(() => since).toBeTruthy();
  const beforeRing = since!;
  const { event_id: ignored } = await sendRing();
  const card = page.getByRole('alertdialog', { name: 'Incoming Call' });
  await expect(card).toContainText('Maya Rivers is calling in Studio planning');
  await expect.poll(async () => (await alerts()).notes).toBeGreaterThan(0);
  await expect.poll(async () => (await alerts()).notifications).toBe(1);
  await card.getByRole('button', { name: 'Ignore' }).click();
  await expect(card).toHaveCount(0);
  page.once('framenavigated', () => {
    replay = { since: beforeRing, id: ignored };
  });
  await page.reload();
  await waitForLoggedInShell(page);
  await expect.poll(() => replayedId).toBe(ignored);
  await expect.poll(() => consumedReplay).toBe(true);
  await expect(card).toHaveCount(0);
  expect(await alerts()).toEqual({ cards: 0, notes: 0, notifications: 0 });

  await sendRing();
  await expect(card).toContainText('Maya Rivers is calling in Studio planning');
  await expect.poll(async () => (await alerts()).notifications).toBe(1);
  await expect.poll(async () => (await alerts()).notes).toBeGreaterThan(0);
  expect((await alerts()).cards).toBe(1);
});
