import { expect, test } from '@playwright/test';
import { DISPOSABLE_HOMESERVER as HS } from '../helpers/disposableAccounts';
import { matrixFetch, threadRelation } from '../helpers/matrix';
import { openMessageMenu } from '../helpers/messageMenu';
import { touch } from '../helpers/touch';
import {
  BRANCH,
  MAP_REPLY,
  TIMEOUT,
  checkJump,
  expectNoHorizontalScroll,
  links,
  panel,
  permalink,
  row,
  seed,
  setupThreadLinkTest,
  shot,
  threadId,
} from './threadLinkTestHelpers';

setupThreadLinkTest();

test.describe('phone thread links', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test(
    'shows distinct reference spots without repeating a jump',
    { tag: '@webkit' },
    async ({ page }) => {
      const { trail, map, launch, printing, route, send } = await seed(page);
      const messages = [
        ['Morning check', route],
        ['Bring a ruler', printing],
        ['Confirm the marked detour', route],
        ['Return to the old mill', route],
      ] as const;
      const mentions = await Promise.all(
        messages.map(([text, target]) =>
          send(trail, `${text}: ${permalink(map, target)}`, threadRelation(launch))
        )
      );
      await links(page).tap();
      const outgoing = panel(page).getByRole('button', { name: /^Reference\b/ });
      await expect(outgoing).toHaveCount(2);
      await outgoing.filter({ hasText: MAP_REPLY }).tap();
      await checkJump(page, printing, route);

      await links(page).tap();
      const incoming = panel(page).getByRole('button', { name: /^Referenced by\b/ });
      await expect(incoming).toHaveCount(4);
      for (const [text] of messages) {
        await expect(incoming.filter({ hasText: text })).toBeVisible();
        await expect(
          panel(page).getByRole('button', { name: new RegExp(`Referenced by.*${text}`) })
        ).toHaveCount(1);
      }
      await expectNoHorizontalScroll(page);
      await incoming.last().scrollIntoViewIfNeeded();
      await expectNoHorizontalScroll(page);
      await shot(page, 'phone-reference-spots');
      await incoming.filter({ hasText: messages[2][0] }).tap();
      await checkJump(page, launch, mentions[2]!);
    }
  );

  test(
    'starts a fresh root, opens the phone sheet and follows start and send anchors',
    { tag: '@webkit' },
    async ({ page }) => {
      const { trail, launch, anchor, user, send } = await seed(page);
      await openMessageMenu(page, row(page, anchor), 'bridge', true);
      await page.getByRole('menuitem', { name: 'Start linked thread' }).click();
      const dialog = page.getByRole('dialog', { name: 'Start linked thread' });
      await dialog.getByLabel('First message').fill(BRANCH);
      await dialog.getByRole('button', { name: 'Create thread' }).click();
      await expect.poll(() => threadId(page), { timeout: TIMEOUT }).not.toBe(launch);
      const branch = threadId(page)!;
      await expect(row(page, branch)).toContainText(BRANCH, { timeout: TIMEOUT });
      await expect(row(page, anchor)).toHaveCount(0);
      const root = await matrixFetch<{ content: Record<string, unknown> }>(
        HS,
        `/rooms/${encodeURIComponent(trail)}/event/${encodeURIComponent(branch)}`,
        { accessToken: user.accessToken }
      );
      expect(root.content['io.mindroom.origin']).toEqual({
        v: 1,
        thread_id: launch,
        event_id: anchor,
      });
      expect(root.content).not.toHaveProperty(['m.relates_to']);
      expect(root.content).not.toHaveProperty(['io.mindroom.fork']);

      await links(page).click();
      await expect(
        panel(page).getByRole('button', { name: 'Started from', exact: true })
      ).toBeVisible();
      await shot(page, 'phone-linked-threads');
      await panel(page).getByRole('button', { name: 'Started from', exact: true }).click();
      await checkJump(page, launch, anchor);
      await shot(page, 'phone-started-marker');
      await page.locator('[data-thread-origin="started"]').click();
      await checkJump(page, branch, branch);
      const column = page.getByTestId('thread-column');
      const back = column.getByRole('button', { name: 'Back', exact: true });
      const expectRoomFocus = () =>
        expect(page).toHaveURL(
          (url) =>
            decodeURIComponent(url.pathname).replace(/\/$/, '').endsWith(`/${trail}/${branch}`) &&
            url.searchParams.get('focusEvent') === '1' &&
            !url.searchParams.has('threadId')
        );
      await back.tap();
      await expectRoomFocus();

      await page.goto(`/home/${encodeURIComponent(trail)}/?threadId=${encodeURIComponent(launch)}`);
      await column.locator('[data-thread-origin="started"]').tap();
      await checkJump(page, branch, branch);
      const swipeBack = () =>
        touch(
          column,
          [
            { type: 'start' },
            { type: 'move', dx: 30, dy: 0 },
            { type: 'move', dx: 150, dy: 0 },
            { type: 'move', dx: 280, dy: 0 },
            { type: 'end' },
          ],
          'start'
        );
      await swipeBack();
      await expectRoomFocus();

      await page.goto('/threads/');
      const card = page.locator(
        `[data-space-threads-list] button[data-thread-root-id="${launch}"]`
      );
      await card.tap({ timeout: TIMEOUT });
      await column.locator('[data-thread-origin="started"]').tap();
      await checkJump(page, branch, branch);
      await back.tap();
      await expect(page).toHaveURL(/\/threads\/$/);
      await expect(card).toBeVisible();
      await card.tap();
      await column.locator('[data-thread-origin="started"]').tap();
      await checkJump(page, branch, branch);
      await swipeBack();
      await expect(page).toHaveURL(/\/threads\/$/);
      await expect(card).toBeVisible();
      await card.tap();
      await expect(row(page, anchor)).toBeVisible();

      const result = await send(trail, 'The footbridge is open.', threadRelation(branch));
      const received = await send(trail, 'The detour is clear for launch.', {
        ...threadRelation(launch),
        'io.mindroom.origin': { v: 1, thread_id: branch, event_id: result },
      });
      await page.locator('[data-thread-origin="sentFrom"]').click({ timeout: TIMEOUT });
      await checkJump(page, branch, result);
      await page.locator('[data-thread-origin="sent"]').click();
      await checkJump(page, launch, received);
    }
  );

  test('distinguishes two sends from the same anchor in the sheet and timeline @webkit', async ({
    page,
  }) => {
    const { trail, launch, anchor, send } = await seed(page);
    const bodies = ['First survey result', 'Second survey result'];
    // Same-room send evidence never contains foreign IDs.
    const destination = await send(trail, 'Survey results');
    const sent = await Promise.all(
      bodies.map((body) =>
        send(trail, body, {
          ...threadRelation(destination),
          'io.mindroom.origin': { v: 1, thread_id: launch, event_id: anchor },
        })
      )
    );
    const chips = page.locator('[data-thread-origin="sent"]');
    await expect(chips).toHaveCount(2, { timeout: TIMEOUT });
    for (const body of bodies) await expect(chips.filter({ hasText: body })).toBeVisible();
    await links(page).tap();
    const reasons = panel(page).getByRole('button', { name: /^Sent to\b/ });
    await expect(reasons).toHaveCount(2);
    await expectNoHorizontalScroll(page);
    await shot(page, 'phone-repeated-sends');
    await reasons.filter({ hasText: bodies[0]! }).tap();
    await checkJump(page, destination, sent[0]!);
    await page.locator('[data-thread-origin="sentFrom"]').first().tap();
    await checkJump(page, launch, anchor);
    await chips.filter({ hasText: bodies[1]! }).tap();
    await checkJump(page, destination, sent[1]!);
  });

  test('shows both reference directions on a single phone jump @webkit', async ({ page }) => {
    const { trail, map, launch, send } = await seed(page);
    const note = await send(map, `See the launch plan: ${permalink(trail, launch)}`);
    await send(trail, `See the survey note: ${permalink(map, note)}`, threadRelation(launch));
    await links(page).tap();
    await expect(panel(page).getByRole('button', { name: /^Reference\b/ })).toHaveCount(1);
    const mutual = panel(page).getByRole('button', { name: /^Reference · Referenced by\b/ });
    await expect(mutual).toBeVisible({ timeout: TIMEOUT });
    await expectNoHorizontalScroll(page);
    await shot(page, 'phone-mutual-reference');
    await mutual.tap();
    await checkJump(page, note, note);
  });
});
