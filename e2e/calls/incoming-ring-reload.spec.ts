import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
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

const callMemberEvent = 'org.matrix.msc3401.call.member';
type SyncEvent = { event_id: string; sender: string; type: string; content: object };
type Sync = {
  next_batch: string;
  rooms?: { join?: Record<string, { timeline?: { events: SyncEvent[] } }> };
};

const verifyRingReplay = async (
  page: Page,
  action: 'ignore' | 'answer elsewhere' | 'join locally' | 'caller redials'
) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Requires a disposable Matrix homeserver');
  const suffix = randomUUID().slice(0, 8);
  const password = 'synthetic-ring-test-password';
  const caller = await registerDisposableUser(`maya_${suffix}`, password);
  const listener = await registerDisposableUser(`rowan_${suffix}`, password);
  const send = (path: string, body: object, accessToken = caller.accessToken) =>
    matrixFetch<{ event_id: string }>(hs, path, {
      accessToken,
      method: 'PUT',
      body: JSON.stringify(body),
    });
  await send(`/profile/${encodeURIComponent(caller.userId)}/displayname`, {
    displayname: 'Maya Rivers',
  });
  const roomId = await createPrivateRoom(hs, caller.accessToken, {
    name: 'Studio planning',
    preset: 'trusted_private_chat',
    invite: [listener.userId],
  });
  await joinRoom(hs, listener.accessToken, roomId);
  const room = `/rooms/${encodeURIComponent(roomId)}`;
  const membership = async ({ userId, accessToken }: typeof caller) => {
    const { device_id: deviceId } = await matrixFetch<{ device_id: string }>(
      hs,
      '/account/whoami',
      { accessToken }
    );
    const key = encodeURIComponent(`_${userId}_${deviceId}_m.call`);
    const path = `${room}/state/${callMemberEvent}/${key}`;
    // Only state and ring events are sent. No RTC service, media or device permissions are used.
    return (joined: boolean) =>
      send(
        path,
        joined
          ? {
              application: 'm.call',
              call_id: '',
              scope: 'm.room',
              device_id: deviceId,
              expires: 120_000,
              focus_active: { type: 'livekit', focus_selection: 'oldest_membership' },
              foci_preferred: [],
            }
          : {},
        accessToken
      );
  };
  const joinCaller = await membership(caller);
  let { event_id: parent } = await joinCaller(true);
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
  const requestedBatches = new Set<string>();
  let replayedId: string | undefined;
  await page.route('**/_matrix/client/v3/sync?**', async (route) => {
    const url = new URL(route.request().url());
    since = url.searchParams.get('since');
    if (since) requestedBatches.add(since);
    if (!since || !replay) return route.continue();
    const requestedReplay = replay;
    replay = undefined;
    url.searchParams.set('since', requestedReplay.since);
    const response = await route.fetch({ url: url.href });
    const body = (await response.json()) as Sync;
    replayBatch = body.next_batch;
    replayedId = body.rooms?.join?.[roomId]?.timeline?.events.find(
      (event) => event.event_id === requestedReplay.id
    )?.event_id;
    return route.fulfill({ response });
  });

  await loginWithPassword(page, { homeserver: hs, username: listener.username, password });
  await expect.poll(() => since).toBeTruthy();
  const beforeRing = since!;
  const { event_id: handled } = await sendRing();
  const card = page.getByRole('alertdialog', { name: 'Incoming Call' });
  await expect(card).toContainText('Maya Rivers is calling in Studio planning');
  await expect.poll(async () => (await alerts()).notes).toBeGreaterThan(0);
  await expect.poll(async () => (await alerts()).notifications).toBe(1);
  if (action === 'ignore') {
    await card.getByRole('button', { name: 'Ignore' }).click();
    await expect(card).toHaveCount(0);
  } else if (action === 'join locally') {
    // Drive the actual app's call store at the connection boundary without requesting a device.
    await page.evaluate(
      async ({ roomId, fixture }) => {
        const { connectAndLeave } = (await import(
          fixture
        )) as typeof import('../fixtures/incoming-ring-local-call');
        connectAndLeave(roomId);
      },
      { roomId, fixture: '/e2e/fixtures/incoming-ring-local-call.ts' }
    );
  } else if (action === 'caller redials') {
    await joinCaller(false);
    await expect(card).toHaveCount(0);
    ({ event_id: parent } = await joinCaller(true));
    await sendRing();
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Ignore' }).click();
    await expect(card).toHaveCount(0);
  } else {
    // The listener's API login is a different device from the browser login.
    const answerElsewhere = await membership(listener);
    await answerElsewhere(true);
    await expect(card).toHaveCount(0);

    // Wait until the browser has applied the withdrawal, while the caller remains in the call.
    const withdrawalSync = page.waitForResponse(async (response) => {
      if (!response.ok() || !new URL(response.url()).pathname.endsWith('/sync')) return false;
      const body = (await response.json()) as Sync;
      return (
        body.rooms?.join?.[roomId]?.timeline?.events.some(
          (event) =>
            event.type === callMemberEvent &&
            event.sender === listener.userId &&
            Object.keys(event.content).length === 0
        ) ?? false
      );
    });
    await answerElsewhere(false);
    const sync = await withdrawalSync;
    const body = (await sync.json()) as Sync;
    await expect.poll(() => requestedBatches.has(body.next_batch)).toBe(true);
  }
  page.once('framenavigated', () => {
    requestedBatches.clear();
    replay = { since: beforeRing, id: handled };
  });
  await page.reload();
  await waitForLoggedInShell(page);
  await expect.poll(() => replayedId).toBe(handled);
  await expect
    .poll(() => replayBatch !== undefined && requestedBatches.has(replayBatch))
    .toBe(true);
  await expect(card).toHaveCount(0);
  expect(await alerts()).toEqual({ cards: 0, notes: 0, notifications: 0 });

  await sendRing();
  await expect(card).toContainText('Maya Rivers is calling in Studio planning');
  await expect.poll(async () => (await alerts()).notifications).toBe(1);
  await expect.poll(async () => (await alerts()).notes).toBeGreaterThan(0);
  expect((await alerts()).cards).toBe(1);
};

test('an ignored incoming ring stays quiet when sync replays it after reload', async ({ page }) => {
  await verifyRingReplay(page, 'ignore');
});

test('a ring answered and left on another device stays quiet when replayed after reload', async ({
  page,
}) => {
  await verifyRingReplay(page, 'answer elsewhere');
});

test('a locally joined ring stays quiet after leaving and reloading', async ({ page }) => {
  await verifyRingReplay(page, 'join locally');
});

test('an ended ring stays quiet after the caller redials, is ignored and reloads', async ({
  page,
}) => {
  await verifyRingReplay(page, 'caller redials');
});
