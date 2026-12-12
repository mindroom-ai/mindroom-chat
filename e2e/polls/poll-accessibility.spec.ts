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
  const dialog = page.getByRole('dialog', { name: 'Create poll' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Add answer' }).click();
  await expect(dialog.getByRole('button', { name: 'Remove answer 1' })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Create poll', exact: true }).click();
  const validationError = dialog.getByRole('alert');
  await expect(validationError).toHaveText('Enter a question.');
  const schemes = ['light', 'dark'] as const;
  for (const colorScheme of schemes) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme-kind', colorScheme);
    await validationError.scrollIntoViewIfNeeded();
    await expect(validationError).toBeInViewport();
    expect(
      await axeFindings(page),
      `${colorScheme} Create poll dialog with validation error`
    ).toEqual([]);
  }

  const question = `Accessible poll ${RUN}`;
  await dialog.getByLabel('Question', { exact: true }).fill(question);
  await dialog.getByLabel('Answer 1', { exact: true }).fill('First option');
  await dialog.getByLabel('Answer 2', { exact: true }).fill('Second option');
  await dialog.getByLabel('Answer 3', { exact: true }).fill('Third option');
  await dialog.getByRole('button', { name: 'Create poll', exact: true }).click();
  const poll = page.locator('[data-poll-card]').filter({ hasText: question });
  await expect(poll).toBeVisible({ timeout: 15_000 });

  for (const colorScheme of schemes) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme-kind', colorScheme);
    expect(await axeFindings(page), `${colorScheme} poll view`).toEqual([]);
  }
});
