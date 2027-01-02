import { readFile } from 'node:fs/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { DiagnosticsPayload } from '../../src/app/diagnostics/diagnosticsExport';
import { chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

const exportTrace = async (page: Page, dialog: Locator) => {
  const downloading = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export diagnostics' }).click();
  const download = await downloading;
  const { deepTrace } = JSON.parse(
    await readFile(await download.path(), 'utf8')
  ) as DiagnosticsPayload;
  return deepTrace;
};

const sessionStart = expect.objectContaining({ name: 'trace.session.start' });

test('About exports and clears opt-in traces and wipes them on Debug mode off', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Requires the disposable Matrix homeserver');
  const { username, password } = await registerDisposableUser(
    `trace_about_${Date.now().toString(36)}`,
    'synthetic-trace-about-password'
  );
  await loginWithPassword(page, { homeserver: DISPOSABLE_HOMESERVER, username, password });
  await chooseFromAccountMenu(page, 'Settings');
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await dialog
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: 'About', exact: true })
    .click();

  const debugMode = dialog.locator('[data-setting-id="debugMode"]').getByRole('switch');
  const traceTile = dialog.locator('[data-setting-id="deepTrace"]');
  const tracing = traceTile.getByRole('switch');
  await expect(debugMode).not.toBeChecked();
  await expect(traceTile).toBeHidden();
  await debugMode.click();
  await expect(tracing).not.toBeChecked();
  await tracing.click();
  await expect(tracing).toBeChecked();
  await expect(traceTile).toContainText('Recording a bounded, privacy-safe');
  expect(await exportTrace(page, dialog)).toMatchObject({
    status: 'recording',
    events: expect.arrayContaining([sessionStart]),
  });

  await traceTile.getByRole('button', { name: 'Clear trace' }).click();
  const cleared = await exportTrace(page, dialog);
  expect(cleared).toMatchObject({ enabled: true, status: 'recording' });
  expect(cleared.events).not.toContainEqual(sessionStart);

  // Refill the ring, then opt out through Debug mode (which also removes the trace controls).
  await tracing.click();
  await expect(tracing).not.toBeChecked();
  await tracing.click();
  await expect(tracing).toBeChecked();
  expect((await exportTrace(page, dialog)).events).toContainEqual(sessionStart);
  await debugMode.click();
  await expect(traceTile).toBeHidden();
  await debugMode.click();
  await expect(tracing).not.toBeChecked();
  expect(await exportTrace(page, dialog)).toMatchObject({
    enabled: false,
    status: 'disabled',
    events: [],
  });
});
