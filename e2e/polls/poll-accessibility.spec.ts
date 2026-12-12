import { existsSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { AXE_PATH, axeFindings } from '../helpers/axe';
import {
  DISPOSABLE_HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { createRoom } from '../helpers/createRoom';
import { loginWithPassword, waitForLoggedInShell } from '../helpers/auth';

const PASSWORD = 'native-polls-accessibility-e2e-password';
const RUN = Date.now().toString(36);

test('poll creation and results have no serious axe findings in light or dark mode', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${DISPOSABLE_HOMESERVER}`);
  test.skip(!existsSync(AXE_PATH), 'axe-core is not installed');
  await page.emulateMedia({ colorScheme: 'light' });
  const user = await registerDisposableUser(`poll_a11y_${RUN}`, PASSWORD);
  const roomId = await createRoom(DISPOSABLE_HOMESERVER, user.accessToken, {
    name: `Poll accessibility ${RUN}`,
  });
  await loginWithPassword(page, { homeserver: DISPOSABLE_HOMESERVER, ...user });
  await waitForLoggedInShell(page);
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  const question = `Accessible poll ${RUN}`;
  await page.getByLabel('Question', { exact: true }).fill(question);
  await page.getByLabel('Answer 1', { exact: true }).fill('First option');
  await page.getByLabel('Answer 2', { exact: true }).fill('Second option');
  await page.getByRole('button', { name: 'Create poll', exact: true }).last().click();
  const poll = page.locator('[data-poll-card]').filter({ hasText: question });
  await expect(poll).toBeVisible({ timeout: 15_000 });

  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme-kind', colorScheme);
    expect(await axeFindings(page), `${colorScheme} poll view`).toEqual([]);
  }
});
