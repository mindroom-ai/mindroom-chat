import { expect, test, type Locator } from '@playwright/test';
import { chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { fingersOn } from '../helpers/fingers';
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
const MID_ANSWER_PARAGRAPH =
  'The second plan adds a separate copy of the data. It keeps the live dashboard fresh but needs a second on-call owner.';
const REPORT = [
  'The current export holds the reporting lock for the entire batch. We can release it after claiming each page of rows instead.',
  'The first plan changes only the existing worker. The tradeoff is a brief delay while the next page queues.',
  MID_ANSWER_PARAGRAPH,
  'On the last seven nights of traffic, neither plan came close to the gateway limit. The longer runs all share the same source table.',
  'I would deploy to one region first and compare export duration and dashboard age before moving the rest of the traffic.',
  'Roll back if the dashboard falls more than two batches behind. The existing batch can catch up without reprocessing the whole day.',
];

/** Put the row at the readable edge, without Playwright's generic viewport centering. */
async function atReadableTop(row: Locator, overlap = 16, edge: 'top' | 'bottom' = 'top') {
  const distance = await row.evaluate(
    (el, { overlap, edge }) => {
      const scroller = el.closest('[data-thread-header-scroller]')!;
      const bottom = scroller.querySelector('[data-thread-header]')!.getBoundingClientRect().bottom;
      scroller.scrollBy({
        top: el.getBoundingClientRect()[edge] - bottom + overlap,
        behavior: 'instant',
      });
      return el.getBoundingClientRect()[edge] - bottom;
    },
    { overlap, edge }
  );
  expect(Math.abs(distance + overlap)).toBeLessThan(2);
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
    const reply = async (accessToken: string, body: string, html?: string, streaming = false) => {
      previous = await sendRoomMessage(HOMESERVER, accessToken, roomId, {
        msgtype: streaming ? 'm.notice' : 'm.text',
        body,
        ...(streaming && { 'io.mindroom.stream_status': 'streaming' }),
        ...(html && { format: 'org.matrix.custom.html', formatted_body: html }),
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: rootId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: previous },
        },
      });
      return previous;
    };
    const answer = (heading: string, streaming = false) =>
      reply(
        agent.accessToken,
        [heading, ...REPORT].join('\n\n'),
        `<h2>${heading}</h2>${REPORT.map((part) => `<p>${part}</p>`).join('')}`,
        streaming
      );
    const firstAnswer = await answer('Plan comparison', true);
    const secondPrompt = await reply(
      reader.accessToken,
      `> <${other.userId}> Not the prompt\n\n${SECOND}`
    );
    const secondAnswer = await answer('Dashboard freshness');
    await reply(other.accessToken, 'How long should we watch the canary?');
    const otherAnswer = await answer('Canary checks');
    await reply(other.accessToken, 'Can you summarize that in the rollout notes?');
    await answer('Rollout notes');

    const context = await browser.newContext({
      baseURL,
      colorScheme: 'light',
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
      const banner = scroll.locator('[data-thread-header-banner]');
      const header = scroll.locator('[data-thread-header]');
      const preview = page.getByRole('button', { name: /^Jump to your prompt:/ });
      const midAnswer = row(secondAnswer).getByText(MID_ANSWER_PARAGRAPH, { exact: true });
      await expect(row(otherAnswer)).toBeVisible({ timeout: 45_000 });
      await atReadableTop(midAnswer, 0);
      await expect(preview).toHaveCount(0);
      const initialHeaderHeight = (await header.boundingBox())!.height;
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
      const headerHeight = (await header.boundingBox())!.height;
      expect(headerHeight).toBeCloseTo(initialHeaderHeight, 0);
      const promptRow = row(secondPrompt);
      const originalBanner = (await banner.boundingBox())!;
      const originalGap = await scroll.getAttribute('data-thread-header-bottom-gap');
      await atReadableTop(row(secondAnswer));
      await expect(preview).toHaveText(`You ${SECOND}`);
      const prompt = (await preview.boundingBox())!;
      const bannerBox = (await banner.boundingBox())!;
      const headerBox = (await header.boundingBox())!;
      const avatar = (await row(secondAnswer).locator('[data-avatar-fallback-id]').boundingBox())!;
      const heading = (await row(secondAnswer).getByRole('heading').boundingBox())!;
      const senderName = (await row(secondAnswer)
        .locator('[data-find-searchable="sender"] span')
        .first()
        .boundingBox())!;
      const bottom = prompt.y + prompt.height;
      const bannerBottom = bannerBox.y + bannerBox.height;
      expect(prompt.x - bannerBox.x).toBeCloseTo(4, 0);
      expect(bannerBox.x + bannerBox.width - prompt.x - prompt.width).toBeCloseTo(4, 0);
      expect(prompt.y).toBeLessThan(originalBanner.y + originalBanner.height);
      expect(prompt.height).toBeGreaterThanOrEqual(25);
      expect(bannerBottom - bottom).toBeCloseTo(1, 0);
      expect(bannerBottom).toBeLessThan(headerBox.y + headerBox.height);
      expect
        .soft(bannerBottom)
        .toBeLessThanOrEqual(Math.min(avatar.y, heading.y, senderName.y) + 1);
      const title = (await banner.getByText(FIRST, { exact: true }).boundingBox())!;
      const you = (await preview.getByText('You').boundingBox())!;
      expect(you.x).toBeCloseTo(title.x, 0);
      expect(prompt.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
      // At the prompt's top edge, even under an action, no invisible touch target shares the hit.
      const options = (await banner.getByRole('button', { name: 'Thread options' }).boundingBox())!;
      const back = (await banner.getByRole('button', { name: 'Back', exact: true }).boundingBox())!;
      expect(
        await preview.evaluate(
          (el, points) => {
            const y = el.getBoundingClientRect().top + 1;
            return points.every((x) => {
              const hits = el.ownerDocument.elementsFromPoint(x, y);
              return (
                el.contains(hits[0] ?? null) &&
                hits.every((hit) => !hit.closest('button') || el.contains(hit))
              );
            });
          },
          [back.x + back.width / 2, options.x + options.width / 2]
        )
      ).toBe(true);
      expect(headerBox.height).toBeCloseTo(headerHeight, 0);
      await expect(scroll).toHaveAttribute('data-thread-header-bottom-gap', originalGap!);
      await shot('edge');
      await atReadableTop(promptRow, 16, 'bottom');
      const promptBox = (await promptRow.boundingBox())!;
      expect(promptBox.y + promptBox.height).toBeGreaterThan(
        originalBanner.y + originalBanner.height
      );
      // The preview still uses the original visibility threshold, not the extended glass edge.
      await expect.soft(preview).toHaveCount(0, { timeout: 1_000 });
      await atReadableTop(midAnswer, 0);
      await expect(preview).toHaveText(`You ${SECOND}`);
      await shot('answer');
      if (SHOTS) {
        await page.emulateMedia({ colorScheme: 'dark' });
        await expect(page.locator('html')).toHaveAttribute('data-theme-kind', 'dark');
        await shot('answer-dark');
        await page.emulateMedia({ colorScheme: 'light' });
      }
      if (!phone) {
        await scroll.evaluate((el) => el.setAttribute('dir', 'rtl'));
        const rtlPrompt = (await preview.boundingBox())!;
        const rtlBanner = (await banner.boundingBox())!;
        const rtlLabel = (await preview.getByText('You').boundingBox())!;
        expect(rtlBanner.x + rtlBanner.width - rtlPrompt.x - rtlPrompt.width).toBeCloseTo(4, 0);
        expect(rtlLabel.x + rtlLabel.width).toBeGreaterThan(rtlPrompt.x + rtlPrompt.width / 2);
        await scroll.evaluate((el) => el.removeAttribute('dir'));
      }
      await banner.getByRole('button', { name: 'Thread options', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Hide thread details' }).click();
      const showDetails = banner.getByRole('button', { name: 'Show thread details' });
      await expect(showDetails).toBeVisible();
      const narrowBanner = (await banner.boundingBox())!;
      const narrowHeader = (await header.boundingBox())!;
      const gap = narrowHeader.y + narrowHeader.height - narrowBanner.y - narrowBanner.height;
      await atReadableTop(promptRow, Math.round(gap) + 4, 'bottom');
      const text = (await promptRow.getByText(SECOND, { exact: true }).boundingBox())!;
      // The prompt isn't gone while its text still shows alongside the collapsed banner.
      expect(text.x + text.width).toBeGreaterThan(narrowBanner.x + narrowBanner.width);
      expect(text.y + text.height).toBeGreaterThan(narrowHeader.y);
      await expect(preview).toHaveCount(0, { timeout: 1_000 });
      await atReadableTop(midAnswer, 0);
      await expect(preview).toHaveText(`You ${SECOND}`);
      await shot('collapsed-details');
      await showDetails.click();
      await atReadableTop(row(firstAnswer));
      await expect(preview).toHaveText(`You ${FIRST}`);
      await atReadableTop(row(secondAnswer));
      await expect(preview).toHaveText(`You ${SECOND}`);
      await expect(page.getByRole('button', { name: 'Jump to Latest' })).toBeVisible();

      const offset = () => scroll.evaluate((el) => el.scrollTop);
      if (phone) {
        // A pan beginning on the preview scrolls the same timeline without activating the jump.
        await atReadableTop(midAnswer, 0);
        const { x, y, width, height } = (await preview.boundingBox())!;
        const touch = await fingersOn(page);
        const startX = x + width / 2;
        const startY = y + height / 2;
        const panDistance = 60;
        await scroll.evaluate((el) => {
          el.addEventListener('click', () => el.setAttribute('data-pan-clicked', ''), {
            capture: true,
            once: true,
          });
        });
        const beforePan = await offset();
        await touch('touchStart', [[0, startX, startY]]);
        await touch('touchMove', [[0, startX, startY + panDistance / 2]]);
        await touch('touchMove', [[0, startX, startY + panDistance]]);
        await expect.poll(offset).toBeLessThan(beforePan - 10);
        expect(await offset()).toBeGreaterThanOrEqual(beforePan - panDistance - 2);
        // A tap during momentum can stop the pan instead of activating the preview.
        await scroll.evaluate((el) => {
          el.addEventListener('scrollend', () => el.setAttribute('data-pan-ended', ''), {
            once: true,
          });
        });
        await touch('touchEnd', []);
        await expect(scroll).toHaveAttribute('data-pan-ended', '');
        await expect(scroll).not.toHaveAttribute('data-pan-clicked', '');
        // Momentum can leave a different answer at the readable edge. Reset for the separate tap.
        await atReadableTop(midAnswer, 0);
        await expect(preview).toHaveText(`You ${SECOND}`);
      }
      const beforeFocus = await offset();
      const fill = () => promptRow.evaluate((el) => getComputedStyle(el).backgroundColor);
      const normalFill = await fill();
      if (phone) await preview.tap();
      else {
        await preview.focus();
        expect(await offset()).toBeCloseTo(beforeFocus, 0);
        await preview.click();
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
