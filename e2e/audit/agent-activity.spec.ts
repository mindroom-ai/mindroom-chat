import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { localDateTimeOnPage } from '../helpers/localDateTime';
import {
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
  setAccountData,
  type MatrixSession,
} from '../helpers/matrix';
import { pressPaletteShortcut } from '../helpers/paletteShortcut';
import { expectRoomCompact, setRoomCompact, toggleRoomView } from '../helpers/roomViewSwitch';

const apiUrl = 'http://127.0.0.1:29598';
const auditPath = '/api/audit/agent-actions';
const roomName = 'Audit workshop';
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
});

const fixtureAction = (roomId: string) => ({
  action_id: 'tool:fixture:1',
  timestamp: '2026-12-01T12:00:00Z',
  agent_name: 'Workshop helper',
  room_id: roomId,
  thread_id: null,
  event_id: null,
  requester_user_id: null,
  category: 'tool_call',
  tool_name: 'read_checklist',
  status: 'completed',
  summary: 'Read the checklist',
  redacted_args_preview: '<img src="fixture" onerror="alert(1)">',
  source_kind: 'tool',
});

const signInForActivity = async (
  page: Page,
  audit: (url: URL, action: ReturnType<typeof fixtureAction>) => { json: unknown; status?: number },
  prepare?: (roomId: string, user: MatrixSession) => Promise<void>
) => {
  const user = await registerDisposableUser(
    `audit_${randomUUID().slice(0, 8)}`,
    'audit-spec-password'
  );
  await setAccountData(HOMESERVER, user.accessToken, user.userId, 'io.mindroom.settings', {
    showUsageInSidebar: true,
  });
  const { room_id: roomId } = await matrixFetch<{ room_id: string }>(HOMESERVER, '/createRoom', {
    method: 'POST',
    accessToken: user.accessToken,
    body: JSON.stringify({
      name: roomName,
      preset: 'private_chat',
      power_level_content_override: { events: { 'io.mindroom.server': 0 } },
    }),
  });
  await prepare?.(roomId, user);
  const action = fixtureAction(roomId);
  const hits = { sessions: 0, probes: [] as URL[], list: [] as URL[], detail: [] as URL[] };

  // As in mockEmptyRoomTriggers, leave the rest of the deployment config in place.
  await page.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as { mindroom?: { computers?: object } };
    await route.fulfill({
      response,
      json: {
        ...config,
        mindroom: { ...config.mindroom, computers: { ...config.mindroom?.computers, apiUrl } },
      },
    });
  });
  await page.route(`${apiUrl}/**`, (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    switch (`${request.method()} ${new URL(request.url()).pathname}`) {
      case 'GET /api/client-sessions/health':
        return route.fulfill({ headers, json: { status: 'ok', service: 'mindroom' } });
      case 'POST /api/client-sessions':
        hits.sessions += 1;
        return route.fulfill({
          headers,
          json: {
            session_token: 'fixture-audit-session',
            user_id: user.userId,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
          },
        });
      case 'GET /api/usage/limits':
        return route.fulfill({ status: 403, headers });
      default:
        return route.fulfill({ status: 404, headers });
    }
  });
  // Playwright runs the most recently registered matching route first.
  await page.route(
    (url) =>
      url.origin === apiUrl &&
      (url.pathname === auditPath || url.pathname.startsWith(`${auditPath}/`)),
    (route) => {
      const request = route.request();
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      expect(request.method()).toBe('GET');
      const url = new URL(request.url());
      if (url.pathname !== auditPath) hits.detail.push(url);
      else if (url.searchParams.get('limit') === '1') hits.probes.push(url);
      else hits.list.push(url);
      return route.fulfill({ headers, ...audit(url, action) });
    }
  );

  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  return { auditView: page.getByTestId('agent-audit-view'), roomId, hits };
};

const bell = (page: Page) => page.getByRole('button', { name: /^Activity(?:,|$)/ });
const activity = (page: Page) => page.getByRole('dialog', { name: 'Activity', exact: true });
const agentActions = (page: Page) => activity(page).getByRole('link', { name: 'Agent actions' });
const successfulAudit = (_url: URL, action: ReturnType<typeof fixtureAction>) => {
  return { json: { items: [action], has_more: false, next_cursor: null } };
};

test('opens Agent actions from the bell without provider usage, filters pages and jumps from detail', async ({
  page,
}) => {
  const result = '<script>fixture result</script>';
  const { auditView, roomId, hits } = await signInForActivity(page, (url, action) => {
    if (url.pathname !== auditPath)
      return {
        json: {
          ...action,
          redacted_result_preview: result,
          redacted_error_preview: null,
          duration_ms: 12,
          metadata: { note: '<em>fixture metadata</em>' },
        },
      };
    switch (url.searchParams.get('cursor')) {
      case 'expired':
        return { status: 400, json: { detail: 'Invalid activity cursor for these filters' } };
      case 'page_2':
        return {
          json: {
            items: [
              action,
              { ...action, action_id: 'tool:fixture:2', summary: 'Read a second checklist' },
            ],
            has_more: true,
            next_cursor: 'expired',
          },
        };
      default:
        return { json: { items: [action], has_more: true, next_cursor: 'page_2' } };
    }
  });
  const rail = page.getByRole('navigation', { name: 'Main', exact: true });
  await rail.getByRole('button', { name: 'Collapse navigation panel' }).click();
  await bell(page).click();
  await expect(agentActions(page)).toBeVisible();
  await expect(rail.getByRole('button', { name: 'Usage', exact: true })).toHaveCount(0);
  expect(hits.probes).toHaveLength(1);
  expect(hits.list).toHaveLength(0);
  await agentActions(page).click();
  await expect(page).toHaveURL(/\/audit\/$/);
  await expect(activity(page)).toBeHidden();
  await expect(rail.getByRole('button', { name: 'Expand navigation panel' })).toBeVisible();
  await expect(bell(page)).not.toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('navigation', { name: 'Activity', exact: true })).toHaveCount(0);
  await expect(auditView.getByRole('heading', { name: 'Agent actions', level: 1 })).toBeVisible();
  const first = auditView.getByRole('button', { name: /Read the checklist/ });
  await expect(first).toBeVisible();
  expect(hits.list).toHaveLength(1);
  const until = auditView.getByRole('button', { name: 'Until', exact: true });
  const filters = auditView.getByRole('button', { name: 'Filters', exact: true });
  await expect(filters).toHaveAttribute('aria-expanded', 'false');
  await expect(until).toHaveCount(0);
  await filters.click();
  await auditView.getByRole('button', { name: 'Room', exact: true, expanded: false }).click();
  await page
    .getByRole('menu', { name: 'Room', exact: true })
    .getByRole('menuitemradio', { name: roomName, exact: true })
    .click();
  await expect.poll(() => hits.list.at(-1)?.searchParams.get('room_id')).toBe(roomId);
  await auditView.getByRole('textbox', { name: 'Agent name' }).fill('Workshop helper');
  await expect.poll(() => hits.list.at(-1)?.searchParams.get('agent_name')).toBe('Workshop helper');
  const search = auditView.getByRole('searchbox', { name: 'Search activity' });
  await search.fill(' checklist ');
  await search.press('Enter');
  await expect.poll(() => hits.list.at(-1)?.searchParams.get('q')).toBe('checklist');
  expect(hits.list).toHaveLength(4);
  const more = auditView.getByRole('button', { name: 'Load more' });
  await more.click();
  const second = auditView.getByRole('button', { name: /Read a second checklist/ });
  await expect(second).toBeVisible();
  await expect(first).toHaveCount(1);
  expect(Object.fromEntries(hits.list[4]?.searchParams ?? [])).toEqual({
    room_id: roomId,
    q: 'checklist',
    agent_name: 'Workshop helper',
    limit: '50',
    cursor: 'page_2',
  });
  await more.click();
  await expect(auditView.getByText(/This page of activity has expired/)).toBeVisible();
  await expect(second).toBeVisible();
  await expect(more).toHaveCount(0);
  expect(hits.list[5]?.searchParams.get('cursor')).toBe('expired');
  await auditView.getByRole('button', { name: 'Refresh activity' }).click();
  await expect(first).toBeVisible();
  await expect(second).toHaveCount(0);
  expect(hits.list).toHaveLength(7);
  expect(hits.list[6]?.searchParams.has('cursor')).toBe(false);

  const untilPicker = page.getByRole('dialog', { name: 'Until', exact: true });
  const day = await localDateTimeOnPage(page, 0, 23, 59);
  await until.click();
  await untilPicker.getByRole('button', { name: 'Next month' }).click();
  await page.keyboard.press('Escape');
  await expect(until).toBeFocused();
  await until.click();
  await untilPicker.getByRole('button', { name: day.label }).click();
  expect(hits.list).toHaveLength(7);
  await untilPicker.getByRole('button', { name: 'Apply' }).click();
  await expect.poll(() => hits.list.at(-1)?.searchParams.get('until')).toBe(day.iso);
  expect(hits.list.at(-1)?.searchParams.has('since')).toBe(false);

  await auditView.getByRole('button', { name: 'Reset filters', exact: true }).press('Enter');
  await expect(filters).toBeFocused();

  await first.click();
  const dialog = page.getByRole('dialog', { name: 'Action detail' });
  await expect(dialog.getByText(result, { exact: true })).toBeVisible();
  await expect(dialog.locator('pre > code').last()).toHaveText(/<em>fixture metadata<\/em>/);
  await expect(dialog.locator('pre img, pre script, pre em')).toHaveCount(0);
  expect(hits.detail.map(({ pathname }) => pathname)).toEqual([`${auditPath}/tool%3Afixture%3A1`]);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(first).toBeFocused();
  await first.click();
  await expect(dialog.getByText(result, { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Jump to room / message' }).click();
  await expect.poll(() => decodeURIComponent(new URL(page.url()).pathname)).toBe(`/home/${roomId}`);
  await expect(dialog).toHaveCount(0);
  expect(hits.detail).toHaveLength(2);
  expect(hits.sessions).toBeGreaterThan(0);
});

test('returns keyboard focus to Agent actions when redaction removes the opener', async ({ page }) => {
  let masked = false;
  const { auditView, hits } = await signInForActivity(page, (url, action) => {
    const detail = url.pathname !== auditPath;
    if (detail) masked = true;
    const record = {
      ...action,
      event_id: '$checklist',
      ...(masked && { summary: '[redacted]', redacted_args_preview: null }),
    };
    if (detail)
      return {
        json: {
          ...record,
          redacted_result_preview: null,
          redacted_error_preview: null,
          duration_ms: 12,
          metadata: {},
        },
      };
    // This search only matched the now-masked summary, not the tool or agent name.
    const items = masked && url.searchParams.has('q') ? [] : [record];
    return { json: { items, has_more: false, next_cursor: null } };
  });

  await page.goto('/audit/');
  await auditView.getByRole('button', { name: 'Filters', exact: true }).click();
  const search = auditView.getByRole('searchbox', { name: 'Search activity' });
  await search.fill('Read the checklist');
  await search.press('Enter');
  await expect.poll(() => hits.list.at(-1)?.searchParams.get('q')).toBe('Read the checklist');
  const opener = auditView.getByRole('button', { name: /Read the checklist/ });
  await opener.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Action detail' });
  await expect(dialog.getByRole('heading', { name: 'Action redacted' })).toBeVisible();
  await expect(auditView.getByText('No agent activity matches these filters.')).toHaveCount(1);
  await expect(opener).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(auditView.locator(':focus')).toHaveCount(1);
});

test('opens Agent actions from the command palette', async ({ page }) => {
  const { auditView } = await signInForActivity(page, successfulAudit);
  await pressPaletteShortcut(page);
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  await palette.getByRole('combobox').fill('tool calls');
  await palette.getByRole('option', { name: /Go to agent actions/ }).click();
  await expect(page).toHaveURL(/\/audit\/$/);
  await expect(palette).toBeHidden();
  await expect(auditView.getByRole('button', { name: /Read the checklist/ })).toBeVisible();
});

test('closes the phone sheet when opening Agent actions from Saved', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 844 });
  const { auditView } = await signInForActivity(page, successfulAudit);
  await page
    .locator('[data-phone-top-bar]')
    .getByRole('button', { name: /^Activity/ })
    .click();
  await activity(page).getByRole('tab', { name: 'Saved' }).click();
  await agentActions(page).click();
  await expect(page).toHaveURL(/\/audit\/$/);
  await expect(activity(page)).toBeHidden();
  await auditView.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page).toHaveURL(/\/activity\/$/);
});

test('hides the bell entry on a 404 but shows the fallback at the direct address', async ({
  page,
}) => {
  const { auditView, hits } = await signInForActivity(page, () => ({
    status: 404,
    json: { detail: 'Not Found' },
  }));
  const probeResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.origin === apiUrl &&
      url.pathname === auditPath &&
      url.searchParams.get('limit') === '1' &&
      response.request().method() === 'GET' &&
      response.status() === 404
    );
  });
  await bell(page).click();
  await expect(activity(page)).toBeVisible();
  const response = await probeResponse;
  await response.finished();
  expect(hits.probes).toHaveLength(1);
  await page.keyboard.press('Escape');
  await expect(activity(page)).toBeHidden();
  await bell(page).click();
  await expect(activity(page)).toBeVisible();
  await expect(agentActions(page)).toHaveCount(0);
  expect(hits.list).toHaveLength(0);

  await page.goto('/audit/');
  await expect(auditView.getByRole('heading', { name: 'Agent actions', level: 1 })).toBeVisible();
  await expect(
    auditView.getByText('This MindRoom server does not support agent activity yet.')
  ).toBeVisible();
  expect(hits.list).toHaveLength(1);
  expect(hits.detail).toHaveLength(0);
});

const inviteWorkshopAgent = async (roomId: string, user: MatrixSession) => {
  const agent = await registerAgentAccount(HOMESERVER, 'maker');
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(agent.userId)}/displayname`, {
    method: 'PUT',
    accessToken: agent.accessToken,
    body: JSON.stringify({ displayname: 'Mira' }),
  });
  await matrixFetch(HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/invite`, {
    method: 'POST',
    accessToken: user.accessToken,
    body: JSON.stringify({ user_id: agent.userId }),
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  await sendStateEvent(
    HOMESERVER,
    agent.accessToken,
    roomId,
    'io.mindroom.server',
    agent.userId,
    { api_origin: apiUrl }
  );
  return agent;
};

const sendWorkshopApproval = async (
  roomId: string,
  user: MatrixSession,
  agent: MatrixSession,
  threadId?: string
) => {
  const card = await matrixFetch<{ event_id: string }>(
    HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/send/io.mindroom.tool_approval/checklist-approval`,
    {
      method: 'PUT',
      accessToken: agent.accessToken,
      body: JSON.stringify({
        msgtype: 'io.mindroom.tool_approval',
        body: 'Approval required: gmail_send',
        approval_id: 'checklist-approval',
        tool_name: 'gmail_send',
        agent_name: 'maker',
        status: 'pending',
        approvable: true,
        requester_id: user.userId,
        approver_user_id: user.userId,
        arguments: { subject: 'Supply checklist' },
        requested_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        ...(threadId && {
          thread_id: threadId,
          'm.relates_to': {
            rel_type: 'm.thread',
            event_id: threadId,
            'm.in_reply_to': { event_id: threadId },
          },
        }),
      }),
    }
  );
  return card.event_id;
};

test('shows a grouped timeline with local context and opens the original approval card', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const title = 'Supplies for the workshop';
  let threadId = '';
  let approvalId = '';
  const { auditView, hits } = await signInForActivity(
    page,
    (url, action) => {
      const command = {
        ...action,
        agent_name: 'maker',
        timestamp: new Date().toISOString(),
        thread_id: threadId,
        event_id: threadId,
        tool_name: 'run_shell_command',
        summary: 'Tool call completed',
      };
      const approval = {
        ...command,
        action_id: 'approval:fixture:4',
        source_kind: 'approval',
        category: 'approval',
        status: 'running',
        event_id: approvalId,
        tool_name: 'gmail_send',
        summary: 'Tool approval requested',
        redacted_args_preview: null,
      };
      const masked = {
        ...command,
        action_id: 'tool:fixture:3',
        summary: '[redacted]',
        redacted_args_preview: null,
      };
      const commands = Array.from({ length: 6 }, (_, index) => ({
        ...command,
        action_id: `tool:command:${index}`,
      }));
      return {
        json: {
          items:
            url.searchParams.get('category') === 'approval'
              ? [approval]
              : [approval, ...commands, masked],
          has_more: false,
          next_cursor: null,
        },
      };
    },
    async (roomId, user) => {
      const agent = await inviteWorkshopAgent(roomId, user);
      threadId = await sendRoomMessage(HOMESERVER, user.accessToken, roomId, {
        msgtype: 'm.text',
        body: 'Make a list for the workshop',
      });
      await sendStateEvent(
        HOMESERVER,
        user.accessToken,
        roomId,
        'io.mindroom.thread_summary',
        threadId,
        {
          version: 1,
          summary: title,
          generated_at: new Date().toISOString(),
          message_count: 1,
        }
      );
      approvalId = await sendWorkshopApproval(roomId, user, agent, threadId);
    }
  );
  await page.goto('/audit/');
  await expect(auditView.getByRole('heading', { name: 'Today' })).toBeVisible();
  const group = auditView.getByRole('button', {
    name: /maker.*ran 6 commands.*Supplies for the workshop/i,
  });
  await expect(group).toBeVisible();
  await group.press('Enter');
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await expect(auditView.getByRole('button', { name: /Ran a command/ })).toHaveCount(6);
  const redacted = auditView.getByRole('listitem').filter({ hasText: 'Action redacted' });
  await expect(redacted).not.toContainText(title);
  await expect(redacted.getByRole('button', { name: 'Thread' })).toHaveCount(0);
  const toggle = auditView.getByRole('switch', { name: 'Show every call' });
  await toggle.press('Space');
  await expect(
    auditView.getByRole('button', { name: /Tool call completed.*run_shell_command/ })
  ).toHaveCount(6);
  await expect(
    auditView.getByRole('button', { name: /\[redacted\].*run_shell_command/ })
  ).toBeVisible();
  await toggle.press('Space');
  await auditView.getByRole('button', { name: 'Approvals', exact: true }).click();
  await expect.poll(() => hits.list.at(-1)?.searchParams.get('category')).toBe('approval');
  await expect(
    auditView.getByRole('button', { name: /maker.*asked for approval to send an email.*Pending/i })
  ).toBeVisible();
  const review = auditView.getByRole('button', { name: 'Review', exact: true });
  await expect(review).toBeInViewport();
  expect(await review.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThanOrEqual(360);
  const reviewLines = await review.getByText('Review', { exact: true }).evaluate((label) => {
    const range = document.createRange();
    range.selectNodeContents(label);
    return new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size;
  });
  expect(reviewLines, 'Review fits on one line at 360px').toBe(1);
  const approvalRow = auditView.getByRole('listitem').filter({
    has: page.getByRole('button', { name: 'Review', exact: true }),
  });
  expect(
    await approvalRow.evaluate((row) => row.scrollWidth - row.clientWidth)
  ).toBeLessThanOrEqual(1);
  await review.click();
  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(threadId);
  const originalCard = page.locator(`[data-message-id="${approvalId}"]`);
  await expect(originalCard.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  await expect(originalCard).toBeInViewport();
  expect(hits.detail).toHaveLength(0);
});

const expectStandaloneReviewTogglesCompact = async (page: Page, startsCompact: boolean) => {
  let approvalId = '';
  let rootId = '';
  const { auditView, roomId } = await signInForActivity(
    page,
    (_url, action) => ({
      json: {
        items: [
          {
            ...action,
            action_id: 'approval:standalone',
            agent_name: 'maker',
            category: 'approval',
            status: 'running',
            source_kind: 'approval',
            tool_name: 'gmail_send',
            summary: 'Tool approval requested',
            event_id: approvalId,
          },
        ],
        has_more: false,
        next_cursor: null,
      },
    }),
    async (id, user) => {
      const agent = await inviteWorkshopAgent(id, user);
      rootId = await sendRoomMessage(HOMESERVER, user.accessToken, id, {
        msgtype: 'm.text',
        body: 'An unrelated room message',
      });
      approvalId = await sendWorkshopApproval(id, user, agent);
    }
  );

  const roomPath = `/home/${encodeURIComponent(roomId)}`;
  await page.goto(roomPath);
  await setRoomCompact(page, startsCompact);
  const compactCard = page.locator(`[data-thread-root-id="${rootId}"]`);
  if (startsCompact) await expect(compactCard).toBeVisible();
  await page.goto('/audit/');
  await auditView.getByRole('button', { name: 'Review', exact: true }).click();
  const originalCard = page.locator(`[data-message-id="${approvalId}"]`);
  const approve = originalCard.getByRole('button', { name: 'Approve', exact: true });
  await expect(approve).toBeVisible();
  await expect(originalCard).toBeInViewport();
  await expectRoomCompact(page, false);
  const { pathname, search } = new URL(page.url());
  if (startsCompact) {
    // Leave the review URL first: a reload of the same entry can keep its router state.
    await page.goto(roomPath);
    await expectRoomCompact(page, true);
    // Like iOS Back from a thread, only the saved path and query are available here.
    await page.goto(`${pathname}${search}`);
    await expect(approve).toBeVisible();
    await expect(originalCard).toBeInViewport();
  }
  await toggleRoomView(page);
  await expectRoomCompact(page, true);
  await expect(compactCard).toBeVisible();
  await expect(originalCard).not.toBeVisible();
  await expect(page).toHaveURL((url) => !url.searchParams.has('focusEvent'));
  if (startsCompact) {
    await page.goto(`${pathname}?focusEvent=1`);
    await expectRoomCompact(page, true);
    await expect(compactCard).toBeVisible();
    await expect(originalCard).not.toBeVisible();
  }
  await page.goto(roomPath);
  await expectRoomCompact(page, true);
  await expect(compactCard).toBeVisible();
};

test('Review opens a standalone approval from a populated Compact room', async ({ page }) => {
  await expectStandaloneReviewTogglesCompact(page, true);
});

test('Review opens a standalone approval from Threads and one click enables Compact', async ({
  page,
}) => {
  await expectStandaloneReviewTogglesCompact(page, false);
});
