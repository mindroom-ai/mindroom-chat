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
import { pressPaletteShortcut } from '../helpers/paletteShortcut';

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
  audit: (url: URL, action: ReturnType<typeof fixtureAction>) => { json: unknown; status?: number }
) => {
  const user = await registerDisposableUser(
    `audit_${randomUUID().slice(0, 8)}`,
    'audit-spec-password'
  );
  await setAccountData(HOMESERVER, user.accessToken, user.userId, 'io.mindroom.settings', {
    showUsageInSidebar: true,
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
  await auditView.getByRole('button', { name: 'Room', exact: true }).click();
  await page.getByRole('menuitemradio', { name: roomName, exact: true }).click();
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

  const until = auditView.getByRole('button', { name: 'Until', exact: true });
  const untilPicker = page.getByRole('dialog', { name: 'Until', exact: true });
  const day = await page.evaluate(() => {
    const now = new Date();
    now.setHours(23, 59, 0, 0);
    return {
      label: new Intl.DateTimeFormat('en', { dateStyle: 'long' }).format(now),
      iso: now.toISOString(),
    };
  });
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
  await page.setViewportSize({ width: 390, height: 844 });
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
