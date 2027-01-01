import { expect, test, type Page } from '@playwright/test';
import { PAGE_ZOOM_DEFAULT, PAGE_ZOOM_MIN } from '../../src/app/preferences/settings';
import { buildLoginPath } from '../env';
import { activeAccountButton } from '../helpers/auth';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import {
  bounds,
  expectNoCompetingHits,
  expectPageZoom,
  measureHitAreas,
  tapBoxedTarget,
} from '../helpers/hitAreas';
import { createPrivateRoom, joinRoom, matrixFetch, sendRoomMessage } from '../helpers/matrix';
import { deferred } from '../helpers/threadHistory';
import { blockWebKitServiceWorkers } from '../helpers/webkit';

// The Activity bell: an agent's mention and its pending tool approval in the person's thread show
// as rows and on the bell's count; Approve answers from the popover; a row opens its thread beside
// the Activity list, and reading it clears the row; resolving a thread takes its question out of
// Activity until something new happens in it; on a phone the top bar's bell opens a sheet.
test.describe.configure({ mode: 'serial', timeout: 240_000 });
test.use(blockWebKitServiceWorkers);

const PASSWORD = 'activity-e2e-password';
const RUN = Date.now().toString(36);
// Wraps onto several lines in the Activity list, as a long answer an agent offers does.
const LONG_OPTION = 'v4 draft, with the rewritten summary and the new install steps';
const REPORT_HEADING = 'Quarterly inventory totals by warehouse';

type Fixture = {
  person: DisposableUser;
  agent: DisposableUser;
  roomId: string;
  askRoot: string;
  approvalId: string;
  approval: Record<string, unknown>;
  replyRoot: string;
  questionRoot: string;
};

const thread = (rootId: string) => ({
  'm.relates_to': { rel_type: 'm.thread', event_id: rootId, is_falling_back: true },
});

const sendEvent = (user: DisposableUser, roomId: string, type: string, content: object) =>
  matrixFetch<{ event_id: string }>(
    HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/send/${type}/act-${Date.now()}-${Math.random()}`,
    { method: 'PUT', accessToken: user.accessToken, body: JSON.stringify(content) }
  );

const seed = async (browserName: string): Promise<Fixture> => {
  const person = await registerDisposableUser(`act_p_${browserName}_${RUN}`, PASSWORD);
  const agent = await registerDisposableUser(`mindroom_act_${browserName}_${RUN}`, PASSWORD);
  const roomId = await createPrivateRoom(HOMESERVER, person.accessToken, {
    name: `Launch ${RUN}`,
    topic: 'Activity rows and their answers',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);

  const askRoot = await sendRoomMessage(HOMESERVER, person.accessToken, roomId, {
    msgtype: 'm.text',
    body: `Preview an inventory report ${RUN}`,
  });
  await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: `${person.userId} I need your approval for the report preview.`,
    'm.mentions': { user_ids: [person.userId] },
    ...thread(askRoot),
  });
  const approval = {
    tool_name: 'draft_inventory_report',
    arguments: {
      command: 'inventory-report preview --group warehouse',
      report_columns: { comparison_period_column: REPORT_HEADING, summary: 'Available stock' },
    },
    agent_name: 'reporter',
    requester_id: person.userId,
    approver_user_id: person.userId,
    approvable: true,
    status: 'pending',
    approval_id: `approval-${RUN}`,
    requested_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    thread_id: askRoot,
  };
  const { event_id: approvalId } = await sendEvent(agent, roomId, 'm.room.message', {
    ...approval,
    msgtype: 'm.notice',
    'io.mindroom.tool_approval': true,
    body: 'React ✅ to approve · Reply to this message to deny',
    format: 'org.matrix.custom.html',
    formatted_body: '<p>React ✅ to approve · Reply to this message to deny</p>',
    ...thread(askRoot),
  });

  const replyRoot = await sendRoomMessage(HOMESERVER, person.accessToken, roomId, {
    msgtype: 'm.text',
    body: `When should I leave for the airport ${RUN}?`,
  });
  await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Leave at 7:45 AM.',
    ...thread(replyRoot),
  });

  const questionRoot = await sendRoomMessage(HOMESERVER, person.accessToken, roomId, {
    msgtype: 'm.text',
    body: `Clean up the release notes ${RUN}`,
  });
  await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Which release should I clean up?',
    'io.mindroom.interactive': {
      creator_agent: 'code',
      question_text: 'Which release should I clean up?',
      options: { '✅': 'v3', '📄': 'v4', '1': 'v3', '2': 'v4' },
      option_labels: {
        '✅': 'v3 final',
        '📄': LONG_OPTION,
        '1': 'v3 final',
        '2': LONG_OPTION,
      },
      source_event_id: questionRoot,
    },
    ...thread(questionRoot),
  });
  return { person, agent, roomId, askRoot, approvalId, approval, replyRoot, questionRoot };
};

const signIn = async (page: Page, user: DisposableUser) => {
  await page.goto(buildLoginPath(HOMESERVER));
  await expect(page.locator('input[name="serverInput"]')).toHaveValue(HOMESERVER, {
    timeout: 60_000,
  });
  await page.locator('input[name="usernameInput"]').fill(user.username);
  await page.locator('input[name="passwordInput"]').fill(user.password);
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(activeAccountButton(page)).toBeVisible({ timeout: 120_000 });
};

const approvalResponses = async (user: DisposableUser, roomId: string) => {
  const { chunk } = await matrixFetch<{
    chunk: { type: string; sender: string; content: Record<string, unknown> }[];
  }>(HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=50`, {
    method: 'GET',
    accessToken: user.accessToken,
  });
  return chunk.filter(
    (event) => event.type === 'io.mindroom.tool_approval_response' && event.sender === user.userId
  );
};

let fixture: Fixture;

test.beforeAll(async ({ browserName }) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  fixture = await seed(browserName);
});

test.describe('phone approval', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  });

  test('the revealed Activity scrollbar leaves Mark all read tappable @webkit', async ({
    page,
    browserName,
  }) => {
    const reader = await registerDisposableUser(`act_scroll_${browserName}_${RUN}`, PASSWORD);
    const roomId = await createPrivateRoom(HOMESERVER, reader.accessToken, {
      name: 'Activity scrollbar',
      invite: [fixture.agent.userId],
    });
    await joinRoom(HOMESERVER, fixture.agent.accessToken, roomId);
    for (let index = 1; index <= 12; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- create the mentions in timeline order.
      const root = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Delivery update ${index}`,
      });
      // eslint-disable-next-line no-await-in-loop -- each mention replies to its own thread.
      await sendRoomMessage(HOMESERVER, fixture.agent.accessToken, roomId, {
        msgtype: 'm.text',
        body: `${reader.userId} The delivery is ready.`,
        'm.mentions': { user_ids: [reader.userId] },
        ...thread(root),
      });
    }

    await signIn(page, reader);
    await page
      .locator('[data-phone-top-bar]')
      .getByRole('button', { name: /^Activity/ })
      .tap();
    const sheet = page.getByRole('dialog', { name: 'Activity' });
    const rows = sheet.locator('[data-activity-row="mention"]');
    await expect(rows).toHaveCount(12, { timeout: 60_000 });
    await sheet.getByRole('switch', { name: 'Unread', exact: true }).tap();
    await expect(rows).toHaveCount(12);

    const track = sheet.getByRole('scrollbar');
    await expect(track).toHaveAttribute('data-overflow', 'true');
    await track.evaluate((bar) => {
      document.getElementById(bar.getAttribute('aria-controls')!)!.scrollTop = 1;
    });
    await expect(track).toHaveAttribute('data-active', 'true');
    const markRead = sheet.getByRole('button', { name: 'Mark all read', exact: true });
    const point = await markRead.evaluate((button) => {
      const { top, right, height } = button.getBoundingClientRect();
      const x = right - 2;
      const y = top + height / 2;
      const thumb = button
        .closest('[role="dialog"]')!
        .querySelector('[data-scrollbar-thumb]')!
        .getBoundingClientRect();
      return {
        x,
        y,
        aligned: y > thumb.top && y < thumb.bottom,
        hitsButton: button.contains(document.elementFromPoint(x, y)),
      };
    });
    expect(point, 'the aligned thumb leaves the edge of the button tappable').toMatchObject({
      aligned: true,
      hitsButton: true,
    });
    await page.touchscreen.tap(point.x, point.y);
    await expect(rows).toHaveCount(0);
  });

  test('the Activity approval toggle and row actions have separate touch targets @webkit', async ({
    page,
  }) => {
    await signIn(page, fixture.person);
    const sheet = page.getByRole('dialog', { name: 'Activity' });
    const modal = sheet.locator(':scope > div').first();
    const unread = sheet.getByRole('switch', { name: 'Unread', exact: true });
    const header = unread.locator('xpath=../..');
    const markRead = header.getByRole('button', { name: 'Mark all read', exact: true });
    const row = sheet.locator('[data-activity-row="approval"]');
    const toggle = row.locator('[data-approval-arguments] button[aria-expanded]');
    const buttons = row.getByRole('button');
    const checkHits = async () => {
      await row.scrollIntoViewIfNeeded();
      await expect(buttons).toHaveCount(5);
      await expectNoCompetingHits(buttons);
      expect(await measureHitAreas(page, buttons)).toEqual({ checked: 5, misses: [] });
    };

    for (const zoom of [PAGE_ZOOM_DEFAULT, PAGE_ZOOM_MIN]) {
      await test.step(`collapsed and expanded at ${zoom}% Page Zoom`, async () => {
        if (zoom === PAGE_ZOOM_MIN) {
          await seedSettings(page, { pageZoom: zoom });
          await page.reload();
          await expectPageZoom(page, zoom);
          await expect(activeAccountButton(page)).toBeVisible({ timeout: 120_000 });
        }
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
        await page
          .locator('[data-phone-top-bar]')
          .getByRole('button', { name: /^Activity/ })
          .tap();
        await expect(toggle).toHaveAttribute('aria-expanded', 'false', { timeout: 60_000 });
        // Folds animates the inner modal even under reduced motion.
        // WebKit can report both sides of a moving seam in its hit stack.
        await modal.evaluate((element) =>
          Promise.all(element.getAnimations().map((animation) => animation.finished))
        );
        const [headerBox, switchBox] = await Promise.all([bounds(header), bounds(unread)]);
        expect.soft(headerBox.height, 'Unread header').toBeCloseTo(44, 0);
        expect.soft(switchBox.height, 'in-flow switch').toBeCloseTo(44, 0);
        expect.soft(switchBox.width).toBeGreaterThanOrEqual(44);
        await expectNoCompetingHits(unread.or(markRead));
        if (zoom === PAGE_ZOOM_DEFAULT) {
          const label = header.getByText('Unread', { exact: true });
          await label.tap();
          await expect(unread).toHaveAttribute('aria-checked', 'true');
          await label.tap();
          await expect(unread).toHaveAttribute('aria-checked', 'false');
        }
        await checkHits();
        if (zoom === PAGE_ZOOM_MIN) await tapBoxedTarget(toggle, 'inset-face');
        else await toggle.tap();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await checkHits();
      });
    }

    await toggle.press('Space');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toBeFocused();
    await row.getByRole('button', { name: /needs approval/ }).tap();
    await expect(page).toHaveURL(
      new RegExp(`/activity/[^/?]+\\?threadId=${encodeURIComponent(fixture.askRoot)}`)
    );
    await expect(sheet).toBeHidden();
  });
});

test('preview and expanded approval values use the narrow Activity column', async ({ page }) => {
  await signIn(page, fixture.person);
  const bell = page.getByRole('button', { name: /^Activity/ }).first();
  await bell.click();
  await expect(page.getByRole('dialog', { name: 'Activity' })).toBeVisible();
  await bell.click();

  const list = page.getByRole('navigation', { name: 'Activity' });
  const args = list.locator('[data-activity-row="approval"] [data-approval-arguments]');
  const toggle = args.locator('button[aria-expanded]');
  for (const state of ['preview', 'expanded']) {
    const open = state === 'expanded';
    if (open) await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', String(open), { timeout: 60_000 });
    await expect(args.getByText(REPORT_HEADING, { exact: true })).toHaveCSS(
      '-webkit-line-clamp',
      open ? 'none' : '3'
    );
    for (const key of ['report_columns', 'comparison_period_column']) {
      const geometry = await args.getByText(key, { exact: true }).evaluate((label) => {
        const { left, bottom, width } = label.getBoundingClientRect();
        const value = label.nextElementSibling!.getBoundingClientRect();
        return {
          indent: Math.abs(value.left - left),
          gap: value.top - bottom,
          widthDifference: Math.abs(width - value.width),
        };
      });
      expect(geometry.indent, `${state} ${key}`).toBeLessThanOrEqual(1);
      expect(geometry.gap, `${state} ${key}`).toBeGreaterThanOrEqual(0);
      expect(geometry.widthDifference, `${state} ${key}`).toBeLessThanOrEqual(1);
    }
  }
});

test('the bell lists what waits and what is new, and answers an approval in place @webkit', async ({
  page,
}) => {
  await signIn(page, fixture.person);
  const bell = page.getByRole('button', { name: /^Activity, \d+ unread$/ });
  await expect(bell).toBeVisible({ timeout: 90_000 });

  await bell.click();
  const popover = page.getByRole('dialog', { name: 'Activity' });
  await expect(popover).toBeVisible();
  const approvalRow = popover.locator('[data-activity-row="approval"]');
  await expect(approvalRow).toContainText('needs approval', { timeout: 60_000 });
  // The tool, and what it runs, as the thread's approval card shows its arguments.
  await expect(approvalRow).toContainText('draft_inventory_report');
  await expect(approvalRow).toContainText('inventory-report preview --group warehouse');
  await expect(popover.locator('[data-activity-row="reply"]')).toContainText('Leave at 7:45 AM.');

  const responseGate = deferred<void>();
  let responseHeld = false;
  await page.route('**/send/io.mindroom.tool_approval_response/**', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    responseHeld = true;
    await responseGate.promise;
    await route.continue();
  });
  const approve = approvalRow.getByRole('button', { name: 'Approve', exact: true });
  try {
    await approve.click();
    await expect
      .poll(() => responseHeld, { message: 'the approval response PUT is held by the route' })
      .toBe(true);
    await expect(approve).toBeDisabled();
    await expect(approvalRow.getByRole('button', { name: 'Deny', exact: true })).toBeDisabled();
    await expect(approvalRow.getByRole('button', { name: 'Details', exact: true })).toBeEnabled();
  } finally {
    responseGate.resolve(undefined);
  }
  await expect(approvalRow).toContainText('Approved');
  await expect
    .poll(async () => (await approvalResponses(fixture.person, fixture.roomId)).length, {
      timeout: 30_000,
    })
    .toBe(1);
  const [response] = await approvalResponses(fixture.person, fixture.roomId);
  expect(response!.content.status).toBe('approved');
  const settled = {
    ...fixture.approval,
    status: 'approved',
    resolved_by: fixture.person.userId,
    msgtype: 'm.notice',
    'io.mindroom.tool_approval': true,
    body: '✅ Approved: draft_inventory_report',
    format: 'org.matrix.custom.html',
    formatted_body: '<p>✅ Approved: draft_inventory_report</p>',
  };
  await sendEvent(fixture.agent, fixture.roomId, 'm.room.message', {
    ...settled,
    'm.relates_to': { rel_type: 'm.replace', event_id: fixture.approvalId },
    'm.new_content': settled,
  });
  await page.goto(
    `/home/${encodeURIComponent(fixture.roomId)}?threadId=${encodeURIComponent(fixture.askRoot)}`
  );
  await expect(
    page.getByRole('button', { name: /^You approved draft_inventory_report/ })
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('region', { name: 'Thread approvals' })).toHaveCount(0);
  await expect(page.getByText(settled.body, { exact: true })).toHaveCount(0);
});

test('a row opens its thread beside the Activity list, and reading it clears the row once left', async ({
  page,
}) => {
  await signIn(page, fixture.person);
  // A second press of the bell, while its popover is open, opens the Activity page.
  const bell = page.getByRole('button', { name: /^Activity/ }).first();
  await bell.click();
  await expect(page.getByRole('dialog', { name: 'Activity' })).toBeVisible();
  await bell.click();
  await expect(page).toHaveURL(/\/activity\/$/);
  await expect(page.getByRole('dialog', { name: 'Activity' })).toBeHidden();

  const list = page.getByRole('navigation', { name: 'Activity' });
  const title = `When should I leave for the airport ${RUN}?`;
  const replyRow = list.locator('[data-activity-row="reply"]').filter({ hasText: title });
  await expect(replyRow).toContainText('Leave at 7:45 AM.', { timeout: 60_000 });
  await replyRow.getByText(title).click();
  await expect(page).toHaveURL(
    new RegExp(`/activity/[^/?]+\\?threadId=${encodeURIComponent(fixture.replyRoot)}`)
  );
  await expect(page.getByRole('main').getByText('Leave at 7:45 AM.')).toBeVisible({
    timeout: 60_000,
  });
  // The list stays beside the thread.
  await expect(list).toBeVisible();

  // With Unread on, the row of the thread beside the list stays while it shows, read once the
  // thread view sends its receipt; once the thread is left, the read row goes.
  await list.getByRole('switch', { name: 'Unread' }).click();
  const row = list.getByText(title);
  await expect(row).toBeVisible();
  await expect(replyRow).not.toContainText('1 new', { timeout: 60_000 });
  await page.goBack();
  await expect(page).toHaveURL(/\/activity\/$/);
  await expect(row).toBeHidden({ timeout: 60_000 });
});

test('resolving a thread takes its question out of Activity until something new happens in it', async ({
  page,
}) => {
  await signIn(page, fixture.person);
  const bell = page.getByRole('button', { name: /^Activity/ }).first();
  await bell.click();
  await expect(page.getByRole('dialog', { name: 'Activity' })).toBeVisible();
  await bell.click();
  await expect(page).toHaveURL(/\/activity\/$/);

  const list = page.getByRole('navigation', { name: 'Activity' });
  const questionRow = list.locator('[data-activity-row="question"]');
  await expect(questionRow).toContainText('Which release should I clean up?', { timeout: 60_000 });
  // A long option wraps, and its button grows with it instead of spilling over its neighbours.
  const longOption = questionRow.getByRole('button', { name: LONG_OPTION });
  const spill = await longOption.evaluate((button) => ({
    height: button.getBoundingClientRect().height,
    overflow: button.scrollHeight - button.clientHeight,
  }));
  expect(spill.height).toBeGreaterThan(40);
  expect(spill.overflow).toBeLessThanOrEqual(1);
  await questionRow.getByText(`Clean up the release notes ${RUN}`).click();
  await expect(page).toHaveURL(
    new RegExp(`/activity/[^/?]+\\?threadId=${encodeURIComponent(fixture.questionRoot)}`)
  );

  // The row goes though its thread still shows beside the list: resolving is the person's answer.
  await page.getByRole('main').getByRole('button', { name: 'Resolve', exact: true }).click();
  const resolved = page.getByRole('main').getByRole('button', { name: 'Resolved' });
  await expect(resolved).toBeVisible();
  await expect(questionRow).toHaveCount(0, { timeout: 30_000 });
  // Wait for the resolution to reach the server so the mention gets a later timestamp.
  await expect(resolved).toBeEnabled();

  await sendRoomMessage(HOMESERVER, fixture.agent.accessToken, fixture.roomId, {
    msgtype: 'm.text',
    body: `${fixture.person.userId} The v4 notes changed again.`,
    'm.mentions': { user_ids: [fixture.person.userId] },
    ...thread(fixture.questionRoot),
  });
  await expect(
    list.locator('[data-activity-row]', { hasText: `Clean up the release notes ${RUN}` })
  ).toBeVisible({ timeout: 60_000 });
  await expect(questionRow).toHaveCount(0);
});

test('on a phone the top bar bell opens Activity as a sheet', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, fixture.person);
  await page
    .locator('[data-phone-top-bar]')
    .getByRole('button', { name: /^Activity/ })
    .click();
  const sheet = page.getByRole('dialog', { name: 'Activity' });
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('[data-activity-list="sheet"]')).toBeVisible();
  await sheet.getByRole('button', { name: 'Close Activity' }).click();
  await expect(sheet).toBeHidden();
});
