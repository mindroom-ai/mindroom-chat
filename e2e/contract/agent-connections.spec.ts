import type { Page } from '@playwright/test';
import { computerServiceStorageKey } from '../../src/app/preferences/accountStorageKeys';
import { composer, expect, openLobby, signIn, test as agentTest } from '../helpers/agentStack';
import { matrixFetch } from '../helpers/matrix';

const test = agentTest.extend<{ connectionsPage: Page }>({
  connectionsPage: async ({ browser, baseURL, stack }, runWithPage) => {
    if (!baseURL) throw new Error('The Connections contract test requires a Chat baseURL');
    const context = await browser.newContext({ baseURL, storageState: undefined });
    try {
      const page = await context.newPage();
      // Choose the server for this disposable account, as Settings would. No discovery trust or
      // intercepted requests: Chat, Matrix, and Connections each serve their actual responses.
      await page.addInitScript(
        ({ origin, key, value }) => {
          if (location.origin === origin) localStorage.setItem(key, value);
        },
        {
          origin: new URL(baseURL).origin,
          key: computerServiceStorageKey(stack.tester.userId),
          value: JSON.stringify(stack.apiUrl),
        }
      );
      await signIn(page, stack);
      await runWithPage(page);
    } finally {
      await context.close();
    }
  },
});

test.use({ agentStackArgs: ['--model', 'stub', '--client-sessions', '--connections'] });
test.describe.configure({ timeout: 300_000 });
// The default contract jobs may pin a backend that predates the personal Connections session endpoints.
test.skip(process.env.E2E_NATIVE_CONNECTIONS !== '1', 'Requires a paired native Connections stack');

const postTo = (page: Page, url: string) =>
  page.waitForResponse(
    (response) => response.url() === url && response.request().method() === 'POST',
    { timeout: 45_000 }
  );

const isChatView = (chatUrl: string, view: string) => (url: URL) =>
  url.origin === new URL(chatUrl).origin &&
  url.pathname === '/manage-connections/' &&
  url.searchParams.get('view') === view;

test('opens native Connections from a conversation and saves personal MCP access', async ({
  connectionsPage: page,
  stack,
}) => {
  await matrixFetch(
    stack.homeserver,
    `/user/${encodeURIComponent(stack.tester.userId)}/account_data/io.mindroom.settings`,
    {
      method: 'PUT',
      accessToken: stack.tester.accessToken,
      body: JSON.stringify({ showConnectionsInSidebar: true }),
    }
  );
  await openLobby(page, stack);
  const lobby = page.url();
  const rail = page.getByRole('button', { name: 'Connections', exact: true });
  await expect(rail).toBeVisible();
  const identityUrl = `${stack.apiUrl}/api/connections/me`;
  const openIdUrl = `${stack.homeserver}/_matrix/client/v3/user/${encodeURIComponent(stack.tester.userId)}/openid/request_token`;
  const [openId, exchange, identity] = await Promise.all([
    postTo(page, openIdUrl),
    postTo(page, `${stack.apiUrl}/api/connections/session/token`),
    page.waitForResponse(
      (response) => response.url() === identityUrl && response.request().method() === 'GET',
      { timeout: 45_000 }
    ),
    rail.click(),
  ]);
  expect(openId.status()).toBe(200);
  expect(exchange.status()).toBe(200);
  expect(identity.status()).toBe(200);
  const authorization = await identity.request().headerValue('authorization');
  expect(authorization?.split(' ', 1)[0]).toBe('MindRoom-Connections');
  const { matrix_user_id: matrixUserId, display_name: displayName } = (await identity.json()) as {
    matrix_user_id: string;
    display_name: string;
  };
  expect(matrixUserId).toBe(stack.tester.userId);
  await expect(page).toHaveURL(isChatView(lobby, 'overview'));
  const directory = page.getByRole('region', { name: 'Connections', exact: true });
  await expect(directory.getByRole('heading', { name: 'Agents & tools', level: 1 })).toBeVisible();
  await expect(
    directory.getByRole('searchbox', { name: 'Search agents, tools, or services' })
  ).toBeVisible();
  await expect(page.getByText(displayName, { exact: true }).and(page.locator('bdi'))).toBeVisible();

  const sections = page.getByRole('navigation', { name: 'Connections sections' });
  const apps = sections.getByRole('button', { name: /^External apps/ });
  const agents = sections.getByRole('button', { name: /^Agents & tools/ });
  await apps.click();
  await expect(page).toHaveURL(isChatView(lobby, 'apps'));
  await expect(page.getByRole('heading', { name: 'MindRoom MCP gateway' })).toBeVisible();
  const helper = page
    .getByRole('region', { name: 'Tool access' })
    .getByText('Helper', { exact: true });
  await helper.click();
  const exposeHelper = page.getByRole('checkbox', { name: 'Expose Helper through MCP' });
  await expect(exposeHelper).toBeEnabled();
  const enabled = !(await exposeHelper.isChecked());
  const selectionUrl = `${stack.apiUrl}/api/connections/mcp/selection`;
  const [save] = await Promise.all([postTo(page, selectionUrl), exposeHelper.click()]);
  expect(save.status()).toBe(200);
  const saved = (await save.json()) as { agents: Record<string, string[] | null> };
  expect(saved.agents.helper).toBe(enabled ? null : undefined);
  await expect(exposeHelper).toBeChecked({ checked: enabled });

  await agents.click();
  await expect(page).toHaveURL(isChatView(lobby, 'overview'));
  await expect(directory.getByRole('heading', { name: 'Agents & tools' })).toBeVisible();
  await apps.click();
  await helper.click();
  await expect(exposeHelper).toBeChecked({ checked: enabled });
  await page.getByRole('button', { name: 'Back to chat', exact: true }).click();
  await expect(page).toHaveURL(lobby);
  await expect(composer(page)).toBeVisible();

  await rail.click();
  await apps.click();
  await page.reload();
  await helper.click();
  await expect(exposeHelper).toBeChecked({ checked: enabled });
});

for (const [kind, path] of [
  ['explicit', '/connections?intent=signin'],
  ['legacy bare', '/connections'],
] as const) {
  test(`signs the standalone browser in through the ${kind} handoff`, async ({
    connectionsPage: page,
    stack,
  }) => {
    const [handoff] = await Promise.all([
      postTo(page, `${stack.apiUrl}/api/connections/session/handoff`),
      page.goto(path, { waitUntil: 'commit' }),
    ]);
    expect(handoff.status()).toBe(303);
    await expect(page).toHaveURL(`${stack.apiUrl}/connections/`);
    // This uses the tab's real cookie jar, independently of whether the standalone UI was built.
    const session = await page.request.get(`${stack.apiUrl}/api/connections/session`);
    expect(session.status()).toBe(200);
    const { matrix_user_id: matrixUserId } = (await session.json()) as { matrix_user_id: string };
    expect(matrixUserId).toBe(stack.tester.userId);
  });
}
