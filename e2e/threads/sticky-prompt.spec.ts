import { expect, test, type Locator } from '@playwright/test';
import { chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';

const PASSWORD = 'sticky-thread-prompt-spec';
const SHOTS = process.env.STICKY_PROMPT_SHOTS;
const FIRST = 'Can you compare the two rollout plans for the nightly export?';
const SECOND =
  'Which plan keeps the reporting dashboard current without adding another service to maintain?';
const REPORT = [
  'The current export holds the reporting lock for the entire batch. We can release it after claiming each page of rows instead.',
  'The first plan changes only the existing worker. The tradeoff is a brief delay while the next page queues.',
  'The second plan adds a separate copy of the data. It keeps the live dashboard fresh but needs a second on-call owner.',
  'On the last seven nights of traffic, neither plan came close to the gateway limit. The longer runs all share the same source table.',
  'I would deploy to one region first and compare export duration and dashboard age before moving the rest of the traffic.',
  'Roll back if the dashboard falls more than two batches behind. The existing batch can catch up without reprocessing the whole day.',
].join('\n\n');

/** Put the row at the readable edge, without Playwright's generic viewport centering. */
async function atReadableTop(row: Locator) {
  const distance = await row.evaluate((el) => {
    const scroller = el.closest<HTMLElement>('[data-thread-header-scroller]')!;
    const top =
      scroller.getBoundingClientRect().top +
      parseFloat(getComputedStyle(scroller).scrollPaddingTop);
    scroller.scrollBy({ top: el.getBoundingClientRect().top - top + 16, behavior: 'instant' });
    return el.getBoundingClientRect().top - top;
  });
  expect(Math.abs(distance + 16)).toBeLessThan(2);
}

for (const phone of [false, true]) {
  const form = phone ? 'phone' : 'desktop';
  test(`sticky prompt tracks the answer being read (${form})`, async ({ browser, baseURL }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
    const reader = await registerDisposableUser(
      `sticky_${form}_${Date.now().toString(36)}`,
      PASSWORD
    );
    const other = await registerDisposableUser(
      `other_${form}_${Date.now().toString(36)}`,
      PASSWORD
    );
    const agent = await registerAgentAccount(HOMESERVER, `sticky_${form}`);
    const roomId = await createPrivateRoom(HOMESERVER, reader.accessToken, {
      name: 'Data operations',
      invite: [other.userId, agent.userId],
    });
    await Promise.all(
      [other, agent].map(({ accessToken }) => joinRoom(HOMESERVER, accessToken, roomId))
    );
    const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.text',
      body: FIRST,
    });
    let previous = rootId;
    const reply = async (accessToken: string, body: string) => {
      previous = await sendRoomMessage(HOMESERVER, accessToken, roomId, {
        msgtype: 'm.text',
        body,
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: rootId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: previous },
        },
      });
      return previous;
    };
    const firstAnswer = await reply(agent.accessToken, `Plan comparison\n\n${REPORT}`);
    const secondPrompt = await reply(
      reader.accessToken,
      `> <${other.userId}> Not the prompt\n\n${SECOND}`
    );
    const secondAnswer = await reply(agent.accessToken, `Dashboard freshness\n\n${REPORT}`);
    await reply(other.accessToken, 'How long should we watch the canary?');
    const otherAnswer = await reply(agent.accessToken, `Canary checks\n\n${REPORT}`);
    await reply(other.accessToken, 'Can you summarize that in the rollout notes?');
    await reply(agent.accessToken, `Rollout notes\n\n${REPORT}`);

    const context = await browser.newContext({
      baseURL,
      serviceWorkers: 'block',
      hasTouch: phone,
      isMobile: phone,
      viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    });
    try {
      const page = await context.newPage();
      const shot = async (name: string) => {
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/${form}-${name}.png` });
      };
      await loginWithPassword(page, {
        homeserver: HOMESERVER,
        username: reader.username,
        password: PASSWORD,
      });
      await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'threaded' });
      const roomPath = `/home/${encodeURIComponent(roomId)}/`;
      await page.goto(`${roomPath}?threadId=${encodeURIComponent(rootId)}`);
      const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
      const scroll = page.locator('[data-thread-header-scroller]');
      const preview = page.getByRole('button', { name: /^Jump to your prompt:/ });
      await expect(row(otherAnswer)).toBeVisible({ timeout: 45_000 });
      await atReadableTop(row(secondAnswer));
      await expect(preview).toHaveCount(0);
      await shot('before');

      await chooseFromAccountMenu(page, 'Settings');
      const settings = page.getByRole('dialog', { name: 'Settings' });
      await settings.getByRole('combobox', { name: 'Search settings' }).fill('Sticky prompt');
      await settings.getByRole('option').filter({ hasText: 'Sticky prompt' }).click();
      const toggle = settings.getByRole('switch', { name: 'Sticky prompt' });
      await expect(toggle).not.toBeChecked();
      await toggle.click();
      await expect(toggle).toBeChecked();
      await expect
        .poll(async () =>
          matrixFetch(
            HOMESERVER,
            `/user/${encodeURIComponent(reader.userId)}/account_data/io.mindroom.client.settings`,
            { accessToken: reader.accessToken }
          ).catch(() => ({}))
        )
        .toMatchObject({ version: 1, stickyThreadPrompt: true });
      await shot('settings');
      await page.goto(`${roomPath}?threadId=${encodeURIComponent(rootId)}`);
      await expect(row(otherAnswer)).toBeVisible({ timeout: 45_000 });
      await atReadableTop(row(otherAnswer));
      await expect(preview).toHaveCount(0);
      await atReadableTop(row(secondAnswer));
      await expect(preview).toHaveText(`You ${SECOND}`);
      await shot('answer');
      await atReadableTop(row(firstAnswer));
      await expect(preview).toHaveText(`You ${FIRST}`);
      await atReadableTop(row(secondAnswer));
      await expect(preview).toHaveText(`You ${SECOND}`);
      await expect(page.getByRole('button', { name: 'Jump to Latest' })).toBeVisible();

      const offset = () => scroll.evaluate((el) => el.scrollTop);
      const beforeFocus = await offset();
      const promptRow = row(secondPrompt);
      const fill = () => promptRow.evaluate((el) => getComputedStyle(el).backgroundColor);
      const normalFill = await fill();
      if (phone) await preview.tap();
      else {
        await preview.focus();
        expect(await offset()).toBeCloseTo(beforeFocus, 0);
        await page.keyboard.press('Enter');
      }
      await expect.poll(fill).not.toBe(normalFill);
      if (!phone) await expect(promptRow).toBeFocused();
      // Centering this prompt can bring the previous answer back to the readable edge.
      await expect(preview.filter({ hasText: SECOND })).toHaveCount(0);
      await page.getByRole('button', { name: 'Jump to Latest' }).click();
      await expect(page.getByRole('button', { name: 'Jump to Latest' })).toHaveCount(0);
      await page.goto(roomPath);
      await expect(scroll).toHaveCount(0);
      await expect(preview).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
}
