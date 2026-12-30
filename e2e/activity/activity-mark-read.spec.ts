import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  joinRoom,
  matrixFetch,
  sendRoomMessage,
  sendStateEvent,
  type MatrixSession,
} from '../helpers/matrix';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { readJoinedRoomFromSavedSync } from '../helpers/storage';
import { deferred, trackReads } from '../helpers/threadHistory';

// Activity's Mark all read against the disposable homeserver of `just hs-up` (or a slot of
// scripts/e2e-slot.sh): another account's thread replies mention the reader, and Mark all read
// clears them in Activity, on the server and in the sidebar. Each run registers its own two
// accounts.
const PASSWORD = 'activity-mark-read-spec-password';
const RUN = Date.now().toString(36);

const registerAndLogin = (name: string): Promise<MatrixSession & { username: string }> =>
  registerDisposableUser(`amr_${name}_${RUN}`, PASSWORD);

const inThread = (rootId: string) => ({
  'm.relates_to': {
    rel_type: 'm.thread',
    event_id: rootId,
    is_falling_back: true,
    'm.in_reply_to': { event_id: rootId },
  },
});

const mentionInThread = (rootId: string, userId: string, text: string) => ({
  msgtype: 'm.text',
  body: `${userId} ${text}`,
  'm.mentions': { user_ids: [userId] },
  ...inThread(rootId),
});

type ServerNotification = { room_id: string; read: boolean; event: { event_id: string } };

/** The reader's notifications of one room as the server lists them: event ID and read flag. */
const serverNotifications = async (session: MatrixSession, roomId: string) => {
  const { notifications } = await matrixFetch<{ notifications: ServerNotification[] }>(
    HOMESERVER,
    '/notifications?limit=50',
    { accessToken: session.accessToken }
  );
  return notifications
    .filter((notification) => notification.room_id === roomId)
    .map((notification) => notification.read);
};

/** Moves within the app without reloading it, as its own links do. */
const openPath = (page: Page, path: string) =>
  page.evaluate((target) => {
    window.history.pushState({}, '', target);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

test('Mark all read in Activity clears the threads it lists, on the server too', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const reader = await registerAndLogin('reader');
  const writer = await registerAndLogin('writer');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Harbor Plans',
    invite: [writer.userId],
  });
  await joinRoom(HOMESERVER, writer.accessToken, roomId);
  const firstRoot = await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Crane schedule',
  });
  const secondRoot = await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Berth assignments',
  });

  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });

  // The replies arrive while the reader is signed in, as an agent's answers do.
  await sendRoomMessage(
    HOMESERVER,
    writer.accessToken,
    roomId,
    mentionInThread(firstRoot, reader.userId, 'the morning crane is booked')
  );
  await sendRoomMessage(
    HOMESERVER,
    writer.accessToken,
    roomId,
    mentionInThread(secondRoot, reader.userId, 'berth four is free on Friday')
  );
  await sendRoomMessage(
    HOMESERVER,
    writer.accessToken,
    roomId,
    mentionInThread(firstRoot, reader.userId, 'the evening crane is booked too')
  );
  // Two roots and three replies, all unread.
  await expect.poll(() => serverNotifications(reader, roomId)).toEqual(Array(5).fill(false));

  const roomLink = page.getByRole('link', { name: /Harbor Plans/ });
  await expect(roomLink).toContainText('5', { timeout: 30_000 });

  await openPath(page, '/activity/');
  const list = page.getByRole('navigation', { name: 'Activity' });
  // One row per thread, each naming the mention.
  const mentions = list.locator('[data-activity-row="mention"]');
  await expect(mentions).toHaveCount(2, { timeout: 30_000 });
  await expect(mentions.filter({ hasText: 'the evening crane is booked too' })).toContainText(
    'mentioned you'
  );
  await expect(mentions.filter({ hasText: 'berth four is free on Friday' })).toContainText(
    'mentioned you'
  );
  const rail = page.getByRole('navigation', { name: 'Main', exact: true });
  await expect(rail.getByRole('button', { name: 'Activity, 2 unread', exact: true })).toBeVisible();

  await list.getByRole('button', { name: 'Mark all read', exact: true }).click();

  // Each thread's receipt reads its root and its replies: the server counts every notification of
  // the room as read.
  await expect
    .poll(() => serverNotifications(reader, roomId), { timeout: 15_000 })
    .toEqual(Array(5).fill(true));
  // Activity keeps the threads listed, read, and the bell's count goes.
  await expect(rail.getByRole('button', { name: 'Activity', exact: true })).toBeVisible();
  await expect(list.locator('[data-activity-row]')).toHaveCount(2);
  await list.getByRole('switch', { name: 'Unread' }).click();
  await expect(list.locator('[data-activity-row]')).toHaveCount(0);
  // The sidebar shows the room read: no count, and no unread mark for its roots by another
  // account.
  await openPath(page, '/home/');
  await expect(roomLink).toBeVisible();
  await expect(roomLink).not.toContainText(/\d/);
  await expect(page.locator('[data-highlight]').filter({ has: roomLink })).toHaveAttribute(
    'data-highlight',
    'false'
  );
});

test('Activity Replies retry a rejected read and keep acknowledged reads after sync and reload', async ({
  page,
}) => {
  test.setTimeout(330_000);
  const reader = await registerAndLogin('reply_reader');
  const writer = await registerDisposableUser(`mindroom_harbor_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Harbor Survey',
    invite: [writer.userId],
  });
  await joinRoom(HOMESERVER, writer.accessToken, roomId);
  const root = (body: string) =>
    sendRoomMessage(HOMESERVER, reader.accessToken, roomId, { msgtype: 'm.text', body });
  const imageRoot = await root('Photograph the inlet');
  const pdfRoot = await root('Check the survey report');
  const write = (content: Record<string, unknown>) =>
    sendRoomMessage(HOMESERVER, writer.accessToken, roomId, content);
  const reply = (rootId: string, content: Record<string, unknown>) =>
    write({ ...content, ...inThread(rootId) });
  const wake = (rootId: string) =>
    reply(rootId, {
      msgtype: 'm.text',
      body: 'Scheduled survey wake',
      'io.mindroom.silent_scheduled': true,
    });

  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });
  await openPath(page, '/activity/');
  const list = page.getByRole('navigation', { name: 'Activity', exact: true });
  const replies = list.getByRole('tab', { name: 'Replies', exact: true });
  const unread = list.getByRole('switch', { name: 'Unread' });
  const markAll = list.getByRole('button', { name: 'Mark all read', exact: true });
  const rows = list.locator('[data-activity-row]');
  const imageRow = rows.filter({ hasText: 'Photograph the inlet' });
  const pdfRow = rows.filter({ hasText: 'Check the survey report' });
  await replies.click();
  await unread.click();

  // Only the attachment metadata is needed for the Activity previews.
  const mxc = `mxc://${writer.userId.slice(writer.userId.indexOf(':') + 1)}`;
  const image = await reply(imageRoot, {
    msgtype: 'm.image',
    body: 'inlet.png',
    url: `${mxc}/inlet`,
    info: { mimetype: 'image/png', w: 640, h: 480 },
  });
  await wake(imageRoot);
  await reply(pdfRoot, {
    msgtype: 'm.file',
    body: 'survey.pdf',
    url: `${mxc}/survey`,
    info: { mimetype: 'application/pdf' },
  });
  await expect(pdfRow).toContainText('File', { timeout: 30_000 });
  await expect(imageRow).toContainText('Image');
  await expect(imageRow).toContainText('1 new');
  const stream = await reply(pdfRoot, {
    msgtype: 'm.text',
    body: 'Checking the survey report',
    'io.mindroom.stream_status': 'streaming',
  });
  const finished = 'The survey report is ready for the harbor crew.';
  const finish = await write({
    msgtype: 'm.text',
    body: `* ${finished}`,
    'm.new_content': {
      msgtype: 'm.text',
      body: finished,
      'io.mindroom.stream_status': 'completed',
    },
    'm.relates_to': { rel_type: 'm.replace', event_id: stream },
  });
  await expect(pdfRow).toContainText(finished, { timeout: 30_000 });
  await expect(rows).toHaveCount(2);

  const receipts = trackReads(page);
  const imageReads = receipts(imageRoot);
  const pdfReads = receipts(pdfRoot);
  const reject = deferred<void>();
  let rejectImageRead = true;
  await page.route(
    (url) => decodeURIComponent(url.pathname).endsWith(`/receipt/m.read/${image}`),
    async (route) => {
      if (!rejectImageRead || route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      rejectImageRead = false;
      await reject.promise;
      await route.fulfill({
        status: 429,
        json: { errcode: 'M_LIMIT_EXCEEDED', error: 'Retry later' },
      });
    }
  );
  try {
    await markAll.click();
    await expect.poll(() => imageReads.dispatched).toEqual([image]);
    await expect.poll(() => pdfReads).toEqual({ dispatched: [finish], acknowledged: [finish] });
    await expect(rows).toHaveCount(0);
  } finally {
    reject.resolve();
  }
  await expect(imageRow).toContainText('1 new');
  await expect(rows).toHaveCount(1);
  expect(imageReads.acknowledged).toEqual([]);
  await markAll.click();
  await expect
    .poll(() => imageReads)
    .toEqual({ dispatched: [image, image], acknowledged: [image] });

  const savedActivity = async () => {
    const saved = await readJoinedRoomFromSavedSync(page, roomId);
    const receipt = saved?.ephemeral.events.find((event) => event.type === 'm.receipt');
    const content = receipt?.content;
    return {
      receipts: {
        imageThread: content?.[image]?.['m.read']?.[reader.userId]?.thread_id,
        pdfThread: content?.[finish]?.['m.read']?.[reader.userId]?.thread_id,
      },
      events: saved?.timeline.events,
    };
  };
  const receiptThreads = { imageThread: imageRoot, pdfThread: pdfRoot };
  // The wake must arrive after the save triggered by the receipts has already happened.
  await expect
    .poll(async () => (await savedActivity()).receipts, { timeout: 75_000 })
    .toEqual(receiptThreads);

  const laterWake = await wake(pdfRoot);
  // A plain reply does not request another save, but a room state change does.
  await sendStateEvent(HOMESERVER, reader.accessToken, roomId, 'm.room.topic', '', {
    topic: 'Harbor survey notes',
  });
  // The saved sync must hold both server receipts and the later wake before reloading.
  await expect
    .poll(
      async () => {
        const { receipts, events } = await savedActivity();
        return { ...receipts, wakeSynced: events?.some((event) => event.event_id === laterWake) };
      },
      { timeout: 75_000 }
    )
    .toEqual({ ...receiptThreads, wakeSynced: true });
  await expect(rows).toHaveCount(0);

  // Prove that the next document can show the read rows before a fresh /sync can repair them.
  const resumeSync = deferred<void>();
  await page.route(/\/_matrix\/client\/[^/]+\/sync(?:\?|$)/, async (route) => {
    await resumeSync.promise;
    await route.continue();
  });
  try {
    await page.reload();
    await replies.click({ timeout: 30_000 });
    await expect(imageRow).toContainText('Image', { timeout: 30_000 });
    await expect(pdfRow).toContainText(finished);
    await unread.click();
    await expect(rows).toHaveCount(0);
  } finally {
    resumeSync.resolve();
  }

  const fresh = 'There is now a second photograph from the east pier.';
  await reply(imageRoot, { msgtype: 'm.text', body: fresh });
  await expect(imageRow).toContainText(fresh, { timeout: 30_000 });
  await expect(imageRow).toContainText('1 new');
  await expect(rows).toHaveCount(1);
  expect(imageReads.dispatched).toEqual([image, image]);
  expect(pdfReads.dispatched).toEqual([finish]);
});
