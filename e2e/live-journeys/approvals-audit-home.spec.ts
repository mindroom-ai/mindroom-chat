import {
  expect,
  messageRow,
  openLobby,
  scrollHomeToRoom,
  sendFromComposer,
  streamStatus,
  test,
  uniqueWord,
  waitForAgentReply,
  waitForThreadEvent,
} from '../helpers/agentStack';
import { createRoom } from '../helpers/createRoom';
import {
  assertReloadPersists,
  attachDisposableJourneyGuards,
  captureJourneyShot,
  checkThemeAndNarrowLayout,
} from '../helpers/liveJourney';
import { createPrivateRoom, matrixFetch, setAccountData } from '../helpers/matrix';

test.use({
  agentStackArgs: ['--client-sessions'],
  clientApiUrl: true,
  viewport: { width: 1280, height: 850 },
  serviceWorkers: 'block',
});
test.describe.configure({ timeout: 300_000 });

const approvalEvent = 'io.mindroom.tool_approval';

test('approves a Helper action and finds its receipt in Agent Activity Audit', async ({
  page,
  stack,
}, testInfo) => {
  const { assertNoJourneyErrors } = attachDisposableJourneyGuards(page, stack.homeserver);
  await openLobby(page, stack);
  // Use the #tag / #expire scenario from agent-approvals.spec.ts. Unlike the #approve shell
  // scenario, the untag action can finish on both models without provisioning a shell worker.
  const prompt = `Mark the poster checklist for review ${uniqueWord('journey')} #tag`;
  await sendFromComposer(page, prompt);
  const column = page.getByTestId('thread-column');
  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toMatch(/^\$/);
  const rootId = new URL(page.url()).searchParams.get('threadId') ?? '';
  await expect(messageRow(column, rootId)).toContainText(prompt);
  const tagged = await waitForAgentReply(stack, rootId, () => true);
  const tag = page.getByRole('button', { name: 'Remove stub-tag tag', exact: true });
  await expect(tag).toBeVisible({ timeout: 60_000 });
  await sendFromComposer(page, 'The posters are ready; remove the review tag #expire');
  const pending = await waitForThreadEvent(
    stack,
    rootId,
    (event) => event.type === approvalEvent && event.content.status === 'pending',
    { description: 'the pending approval card' }
  );
  const tool = stack.expireApprovalTool ?? 'untag_thread';
  const operation = stack.consolidatedThreadTags ? `${tool} / untag` : tool;
  expect(pending.content.tool_name).toBe(tool);

  const bar = page.getByRole('region', { name: 'Thread approvals' });
  await expect(bar).toContainText('Helper is waiting for you', { timeout: 60_000 });
  await expect(bar).toContainText(operation);
  await bar.getByRole('button', { name: /^Review 1/ }).click();
  const review = page.getByRole('dialog', { name: 'Helper wants to do 1 thing' });
  await expect(review).toContainText('stub-tag');
  await captureJourneyShot(page, testInfo, 'approval-review');
  await review.getByRole('button', { name: 'Approve once', exact: true }).click();
  await expect(review).toContainText('Approved', { timeout: 60_000 });
  await review.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(bar).toBeHidden();
  const receipt = page.getByRole('button', { name: new RegExp(`^You approved ${operation}`) });
  await expect(receipt).toBeVisible({ timeout: 60_000 });
  const reply = await waitForThreadEvent(
    stack,
    rootId,
    (event) =>
      event.sender === stack.agents.helper &&
      event.event_id !== tagged.event_id &&
      event.type === 'm.room.message' &&
      streamStatus(event) === 'completed',
    { timeout: 120_000, description: 'the completed reply after removing the tag' }
  );
  await expect(messageRow(column, reply.event_id)).toBeVisible();
  await expect(tag).toHaveCount(0);

  await page
    .getByRole('navigation', { name: 'Main', exact: true })
    .getByRole('button', { name: /^Activity(?:,|$)/ })
    .click();
  await page
    .getByRole('dialog', { name: 'Activity', exact: true })
    .getByRole('link', { name: 'Agent actions', exact: true })
    .click();
  await expect(page).toHaveURL(/\/audit\/$/);
  const audit = page.getByTestId('agent-audit-view');
  await expect(audit.getByRole('heading', { name: 'Agent actions', level: 1 })).toBeVisible();
  const matching = audit.getByRole('button').filter({
    has: page.getByText(`Approval granted: ${tool}`, { exact: true }),
  });
  const lobby = await matrixFetch<{ name: string }>(
    stack.homeserver,
    `/rooms/${encodeURIComponent(stack.rooms.lobby)}/state/m.room.name/`,
    { accessToken: stack.tester.accessToken }
  );
  const choose = async (filter: string, option: string) => {
    await audit.getByRole('button', { name: filter, exact: true, expanded: false }).click();
    await page
      .getByRole('menu', { name: filter, exact: true })
      .getByRole('menuitemradio', { name: option, exact: true })
      .click();
  };
  const filterApproval = async () => {
    await audit.getByRole('button', { name: 'Approvals', exact: true }).click();
    await audit.getByRole('button', { name: /^Filters/ }).click();
    await choose('Room', lobby.name);
    await choose('Status', 'Approved');
    // The feed is newest first. Jump from detail below to prove it's this run even on a reused slot.
    await expect(matching.first()).toBeVisible({ timeout: 30_000 });
  };
  await filterApproval();
  await choose('Status', 'Denied');
  const rows = audit.getByRole('listitem');
  const deniedStatus = page.getByText('Denied', { exact: true });
  const denied = rows.filter({ has: deniedStatus }).first();
  const empty = audit.getByText('No agent activity matches these filters.', { exact: true });
  await expect(empty.or(denied)).toBeVisible({ timeout: 30_000 });
  await expect(rows.filter({ hasNot: deniedStatus })).toHaveCount(0);
  await choose('Status', 'Approved');
  await expect(matching.first()).toBeVisible();

  const detail = page.getByRole('dialog', { name: 'Action detail' });
  const openDetail = async () => {
    await Promise.all([
      page.waitForResponse(
        (response) =>
          response.ok() &&
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname.startsWith('/api/audit/agent-actions/')
      ),
      matching.first().click(),
    ]);
    await expect(detail.getByText('Loading action detail…', { exact: true })).toHaveCount(0);
    await expect(detail.getByText(tool, { exact: true })).toBeVisible();
    await expect(detail.getByText('Approved', { exact: true })).toBeVisible();
    await expect(detail.getByText(rootId, { exact: true })).toBeVisible();
    await expect(detail.getByRole('alert')).toHaveCount(0);
  };
  await openDetail();
  await captureJourneyShot(page, testInfo, 'audit-detail');
  await detail.getByRole('button', { name: 'Close action detail', exact: true }).click();
  await expect(detail).toBeHidden();
  await assertReloadPersists(page, async () => {
    // The records persist; the audit filters and detail selection are intentionally transient.
    await filterApproval();
    await openDetail();
  });
  await detail.getByRole('button', { name: 'Open thread', exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(rootId);
  await expect(receipt).toBeVisible();
  assertNoJourneyErrors();
});

test('browses Home Rooms, Direct messages and Agents in both themes and widths', async ({
  page,
  stack,
}, testInfo) => {
  const { assertNoJourneyErrors } = attachDisposableJourneyGuards(page, stack.homeserver);
  const roomName = `Workshop planning ${uniqueWord('home')}`;
  const dmName = `Personal notes ${uniqueWord('home')}`;
  const {
    homeserver,
    tester: { accessToken, userId },
  } = stack;
  const [room, direct] = await Promise.all([
    createRoom(homeserver, accessToken, { name: roomName }),
    createPrivateRoom(homeserver, accessToken, { name: dmName, isDirect: true }),
  ]);
  const readDirects = (): Promise<Record<string, string[]>> =>
    matrixFetch<Record<string, string[]>>(
      homeserver,
      `/user/${encodeURIComponent(userId)}/account_data/m.direct`,
      { accessToken }
    ).catch((error: unknown) => {
      if (error instanceof Error && error.message.startsWith('Matrix API 404 ')) return {};
      throw error;
    });
  try {
    // Matrix replaces the entire map, including DMs already on a reused slot.
    const directs = await readDirects();
    await setAccountData(homeserver, accessToken, userId, 'm.direct', {
      ...directs,
      [userId]: [...(directs[userId] ?? []), direct],
    });
    await page.goto(`/home/${encodeURIComponent(room)}`);
    await page
      .getByRole('navigation', { name: 'Main', exact: true })
      .getByRole('button', { name: /^Home(?:,|$)/ })
      .click();
    await expect(page).toHaveURL(/\/home\/$/);
    const home = page.getByRole('navigation', { name: 'Home', exact: true });
    const tab = (name: string) => home.getByRole('tab', { name: new RegExp(`^${name}(?:,|$)`) });
    const tabs = [tab('Rooms'), tab('DMs'), tab('Agents')];

    await checkThemeAndNarrowLayout(page, {
      checkVisible: async (check) => {
        await tab('Rooms').click();
        await scrollHomeToRoom(page, room);
        const rooms = home.getByTestId('room-nav-category');
        await check(...tabs, rooms.getByRole('link', { name: roomName }));
        await tab('DMs').click();
        const dmFilter = home.getByRole('textbox', { name: 'Filter direct messages' });
        await dmFilter.fill(dmName);
        const dms = home.getByTestId('home-direct-section');
        await check(...tabs, dmFilter, dms.getByRole('link', { name: new RegExp(dmName) }));
        await tab('Agents').click();
        const agents = home.getByTestId('home-agents-section');
        await check(
          ...tabs,
          home.getByRole('textbox', { name: 'Filter agents' }),
          agents.getByText('Helper', { exact: true })
        );
      },
    });
    await captureJourneyShot(page, testInfo, 'home-agents');
    assertNoJourneyErrors();
  } finally {
    const { [userId]: ownDirects, ...otherDirects } = await readDirects();
    if (ownDirects?.includes(direct)) {
      const remaining = ownDirects.filter((id) => id !== direct);
      await setAccountData(
        homeserver,
        accessToken,
        userId,
        'm.direct',
        remaining.length ? { ...otherDirects, [userId]: remaining } : otherDirects
      );
    }
    await Promise.all(
      [room, direct].map((id) =>
        matrixFetch(homeserver, `/rooms/${encodeURIComponent(id)}/leave`, {
          method: 'POST',
          accessToken,
          body: '{}',
        })
      )
    );
  }
});
