import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { DISPOSABLE_HOMESERVER as HS, registerDisposableUser } from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';

const STREAMING = 'I’m checking the sample release package.';
const FINISHED = 'Release review complete: all three sample builds are ready to ship.';
const MID_TURN = 'The staging manifest is attached to the review checklist.';
const VIEW = 'Scout finished · View';
const DISMISS = 'Dismiss reply notice';
const BASELINE = process.env.REPLY_ABOVE_BASELINE === '1';
const SHOTS = process.env.REPLY_ABOVE_SHOTS;

const setup = async (page: Page) => {
  const reader = await registerDisposableUser(
    `release_${Date.now()}_${test.info().testId.slice(-6)}`,
    'release-example-test-password'
  );
  const agent = await registerAgentAccount(HS, 'scout');
  for (const [account, displayname] of [
    [agent, 'Scout'],
    [reader, 'Riley'],
  ] as const) {
    await matrixFetch(HS, `/profile/${encodeURIComponent(account.userId)}/displayname`, {
      method: 'PUT',
      accessToken: account.accessToken,
      body: JSON.stringify({ displayname }),
    });
  }
  const roomId = await createRoom(HS, reader.accessToken, {
    name: 'Release Studio',
    invite: [agent.userId],
  });
  await joinRoom(HS, agent.accessToken, roomId);
  const send = (token: string, body: string, extra = {}) =>
    sendRoomMessage(HS, token, roomId, { msgtype: 'm.text', body, ...extra });
  const rootId = await send(reader.accessToken, 'Can we ship the sample release?');
  const inThread = {
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: rootId,
      is_falling_back: true,
      'm.in_reply_to': { event_id: rootId },
    },
  };
  const replyId = await send(agent.accessToken, STREAMING, {
    ...inThread,
    'io.mindroom.stream_status': 'streaming',
  });
  for (let i = 1; i <= 36; i += 1) {
    await send(
      reader.accessToken,
      `Sample build ${i}: artifacts uploaded to the release folder.\nThe checksum matches the staging manifest.\nThe QA log is ready for review.`,
      inThread
    );
  }
  await send(
    reader.accessToken,
    'The test report and the QA checklist are in the package.',
    inThread
  );
  await send(reader.accessToken, MID_TURN, inThread);
  const finish = () =>
    send(agent.accessToken, `* ${FINISHED}`, {
      'm.relates_to': { rel_type: 'm.replace', event_id: replyId },
      'm.new_content': {
        msgtype: 'm.text',
        body: FINISHED,
        'io.mindroom.stream_status': 'completed',
      },
    });

  await loginWithPassword(page, {
    homeserver: HS,
    username: reader.username,
    password: reader.password,
  });
  await seedRoomOverviewState({
    page,
    roomId,
    userId: reader.userId,
    viewMode: 'compact',
    filterState: createDefaultThreadFilterState(),
  });
  await page.addInitScript(() => localStorage.setItem('mindroom.threadColumn.layout', '"beside"'));
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const card = page.locator(`[data-thread-root-id="${rootId}"]`);
  await card.click();
  const rows = page.locator('[data-timeline-rows][data-thread-count]');
  const reply = rows.locator(`[data-message-id="${replyId}"]`);
  const scroll = rows.locator('xpath=../..');
  const preview = card.locator('[data-compact-card-preview]');
  const midTurn = rows.getByText(MID_TURN, { exact: true });
  await expect(midTurn).toBeInViewport();
  await expect(reply).toHaveCount(0); // Exercise the measurement of an unmounted row.
  await expect(preview).toHaveText(`Riley: ${MID_TURN}`);
  return {
    reply,
    midTurn,
    scroll,
    preview,
    finish,
    followUp: (body: string) => send(reader.accessToken, body, inThread),
  };
};

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.mouse.move(4, 410); // Keep transient row actions out of the screenshot.
  await page.screenshot({ path: `${SHOTS}/${name}.png`, animations: 'disabled' });
};

const scrollThread = async (scroll: ReturnType<Page['locator']>, delta: number) => {
  await scroll.hover();
  await scroll.page().mouse.wheel(0, delta);
};

test.setTimeout(120_000);
test.use({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });

test('finds the finished reply above the latest thread row and updates the card', async ({
  page,
}) => {
  const { reply, midTurn, scroll, preview, finish, followUp } = await setup(page);
  const active = page.getByRole('button', { name: 'Scout is replying above' });
  const view = page.getByRole('button', { name: VIEW });
  if (!BASELINE) {
    await expect(active).toBeVisible();
    await shot(page, 'after-streaming-dark');
  }
  const before = await midTurn.evaluate((el) => el.getBoundingClientRect().top);
  const synced = BASELINE
    ? page.waitForResponse(
        async (response) =>
          response.url().includes('/sync?') &&
          response.ok() &&
          (await response.text()).includes(FINISHED)
      )
    : undefined;
  await finish();
  await synced;
  if (BASELINE) {
    await expect(view).toHaveCount(0);
    await expect(preview).toHaveText(`Riley: ${MID_TURN}`);
    await shot(page, 'before-dark');
    return;
  }
  await expect(view).toBeVisible();
  await expect(active).toHaveCount(0);
  await expect(preview).toHaveText(`Scout: ${FINISHED}`);
  // The off-screen reply may grow. What should stay put is the reader’s visible row.
  await expect
    .poll(() => midTurn.evaluate((el) => el.getBoundingClientRect().top))
    .toBeCloseTo(before, 0);
  await shot(page, 'after-finished-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme-kind', 'light');
  await shot(page, 'after-finished-light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme-kind', 'dark');

  await scrollThread(scroll, -160);
  const latest = page.getByRole('button', { name: 'Jump to Latest' });
  await expect(latest).toBeVisible();
  await expect(view).toBeVisible();
  const [viewBox, latestBox] = await Promise.all([view.boundingBox(), latest.boundingBox()]);
  expect(viewBox!.y + viewBox!.height).toBeLessThan(latestBox!.y);
  await shot(page, 'after-coexist-dark');

  await view.click();
  await expect(reply).toBeInViewport();
  await expect(reply).toContainText(FINISHED);
  await expect(view).toHaveCount(0);
  await latest.click();
  await expect(reply).toHaveCount(0);
  await expect(view).toHaveCount(0);
  const newer = 'A new release candidate is ready for a separate review.';
  await followUp(newer);
  await expect(preview).toHaveText(`Riley: ${newer}`);
});

for (const action of ['dismiss', 'scroll into view'] as const) {
  test(`does not show the finish again after ${action}`, async ({ page }) => {
    const { reply, scroll, finish } = await setup(page);
    await finish();
    const view = page.getByRole('button', { name: VIEW });
    await expect(view).toBeVisible();
    if (action === 'dismiss') {
      const before = await scroll.evaluate((el) => el.scrollTop);
      await page.getByRole('button', { name: DISMISS }).click();
      await expect(view).toHaveCount(0);
      expect(await scroll.evaluate((el) => el.scrollTop)).toBe(before);
    } else {
      await scrollThread(scroll, -9000);
      await expect(reply).toBeInViewport();
      await expect(view).toHaveCount(0);
      await page.getByRole('button', { name: 'Jump to Latest' }).click();
      await expect(reply).toHaveCount(0);
      await expect(view).toHaveCount(0);
    }
  });
}
