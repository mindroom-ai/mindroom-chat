import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom } from '../helpers/matrix';

test('opens the eligible room’s Mac download dialog in a browser without a desktop bridge', async ({
  context,
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const password = randomUUID();
  const viewer = await registerDisposableUser(`mac_viewer_${suffix}`, password);
  const agent = await registerDisposableUser(`mindroom_studio_${suffix}`, password);
  const roomId = await createRoom(HOMESERVER, viewer.accessToken, {
    name: 'Mac Access room',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);

  const downloadUrl = 'https://example.test/MindRoom-Chat.dmg';
  const provisioningHeaders = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'X-Matrix-OpenID-Token',
  };
  await context.addInitScript(() => {
    Object.defineProperties(navigator, {
      userAgentData: { value: { platform: 'macOS', mobile: false } },
      maxTouchPoints: { value: 0 },
    });
  });
  await context.route(`${HOMESERVER}/v1/local-mindroom/connections`, (route) =>
    route.fulfill({
      headers: provisioningHeaders,
      json: { connections: [{ namespace: suffix, client_name: 'Studio Mac' }] },
    })
  );
  await context.route(`${HOMESERVER}/v1/desktop/owned-agents`, (route) =>
    route.fulfill({ headers: provisioningHeaders, json: { owned_agents: [] } })
  );
  await context.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...config, macApp: { offer: true, downloadUrl } } });
  });

  await page.setViewportSize({ width: 1600, height: 1000 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  expect(await page.evaluate(() => 'mindroomDesktop' in window)).toBe(false);
  const action = page.getByRole('button', { name: 'Give Mac Access', exact: true });
  const download = page.getByRole('dialog').getByRole('link', {
    name: 'Download MindRoom Chat for Mac',
  });
  await expect(action).toBeVisible();
  await expect(download).toHaveCount(0);
  await action.click();
  await expect(download).toHaveAttribute('href', downloadUrl);
});
