import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { setAccountData } from '../helpers/matrix';

const apiUrl = 'http://127.0.0.1:29598';
const auditPath = '/api/audit/agent-actions';
const roomName = 'Audit workshop';
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

test.use({ serviceWorkers: 'block' });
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
  { showUsageInSidebar = true } = {}
) => {
  const user = await registerDisposableUser(
    `audit_${randomUUID().slice(0, 8)}`,
    'audit-spec-password'
  );
  await setAccountData(HOMESERVER, user.accessToken, user.userId, 'io.mindroom.settings', {
    showUsageInSidebar,
  });
  const roomId = await createRoom(HOMESERVER, user.accessToken, { name: roomName });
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
  const usageView = page.getByTestId('usage-view');
  const usageEntry = page
    .getByRole('navigation', { name: 'Main', exact: true })
    .getByRole('button', { name: 'Usage', exact: true });
  return { usageView, usageEntry, roomId, hits };
};

test('opens Agent Activity from the sidebar without provider usage, filters pages and jumps from detail', async ({
  page,
}) => {
  const result = '<script>fixture result</script>';
  const { usageView, usageEntry, roomId, hits } = await signInForActivity(page, (url, action) => {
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
  await expect(usageEntry).toBeVisible();
  expect(hits.probes).toHaveLength(1);
  expect(hits.list).toHaveLength(0);
  await usageEntry.click();
  await expect(
    usageView.getByRole('button', { name: 'Agent Activity', pressed: true })
  ).toBeVisible();
  const first = usageView.getByRole('button', { name: /Read the checklist/ });
  await expect(first).toBeVisible();
  expect(hits.list).toHaveLength(1);
  const room = usageView.getByRole('combobox', { name: 'Room' });
  await room.selectOption({ label: roomName });
  await expect.poll(() => hits.list.at(-1)?.searchParams.get('room_id')).toBe(roomId);
  await usageView.getByRole('textbox', { name: 'Agent name' }).fill('Workshop helper');
  await expect.poll(() => hits.list.at(-1)?.searchParams.get('agent_name')).toBe('Workshop helper');
  const search = usageView.getByRole('searchbox', { name: 'Search activity' });
  await search.fill(' checklist ');
  await search.press('Enter');
  await expect.poll(() => hits.list.at(-1)?.searchParams.get('q')).toBe('checklist');
  expect(hits.list).toHaveLength(4);
  const more = usageView.getByRole('button', { name: 'Load more' });
  await more.click();
  const second = usageView.getByRole('button', { name: /Read a second checklist/ });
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
  await expect(usageView.getByText(/This page of activity has expired/)).toBeVisible();
  await expect(second).toBeVisible();
  await expect(more).toHaveCount(0);
  expect(hits.list[5]?.searchParams.get('cursor')).toBe('expired');
  await usageView.getByRole('button', { name: 'Refresh activity' }).click();
  await expect(first).toBeVisible();
  await expect(second).toHaveCount(0);
  expect(hits.list).toHaveLength(7);
  expect(hits.list[6]?.searchParams.has('cursor')).toBe(false);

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

test('opens Agent Activity from Home Options when Usage is hidden from the rail', async ({
  page,
}) => {
  const { usageView, usageEntry, hits } = await signInForActivity(
    page,
    (_url, action) => ({ json: { items: [action], has_more: false, next_cursor: null } }),
    { showUsageInSidebar: false }
  );
  await expect(usageEntry).toHaveCount(0);
  await page.getByRole('button', { name: 'Home Options' }).click();
  const usageOption = page.getByRole('menuitem', { name: 'Usage', exact: true });
  await expect(usageOption).toBeVisible();
  await usageOption.click();
  await expect(
    usageView.getByRole('button', { name: 'Agent Activity', pressed: true })
  ).toBeVisible();
  await expect(usageView.getByRole('button', { name: /Read the checklist/ })).toBeVisible();
  expect(hits.probes).toHaveLength(1);
});

test('shows the older-backend fallback only after an audit endpoint 404', async ({ page }) => {
  const { usageView, usageEntry, hits } = await signInForActivity(page, () => ({
    status: 404,
    json: { detail: 'Not Found' },
  }));
  await expect.poll(() => hits.probes.length).toBe(1);
  await expect(usageEntry).toHaveCount(0);
  // Without either API, only a direct visit to the URL opens the Usage page.
  await page.goto('/usage/');
  await expect(usageView.getByRole('button', { name: 'Usage', pressed: true })).toBeVisible();
  await usageView.getByRole('button', { name: 'Agent Activity' }).click();
  await expect(
    usageView.getByText('This MindRoom server does not support agent activity yet.')
  ).toBeVisible();
  expect(hits.sessions).toBeGreaterThan(0);
  expect(hits.list).toHaveLength(1);
  expect(hits.detail).toHaveLength(0);
  await usageView.getByRole('button', { name: 'Usage', exact: true }).click();
  await expect(usageView.getByRole('button', { name: 'Usage', pressed: true })).toBeVisible();
  await expect(usageView.getByText(/does not support agent activity/)).toHaveCount(0);
});
