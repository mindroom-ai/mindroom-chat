import { existsSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { AXE_PATH, axeFindings } from '../helpers/axe';
import {
  fillPollEditor,
  openPollRoom,
  skipIfNoDisposableHomeserver,
  submitPollEditor,
} from '../helpers/polls';

const RUN = Date.now().toString(36);

test('poll creation and results have no serious axe findings in light or dark mode', async ({
  page,
}) => {
  await skipIfNoDisposableHomeserver();
  test.skip(!existsSync(AXE_PATH), 'axe-core is not installed');
  await page.emulateMedia({ colorScheme: 'light' });
  await openPollRoom(page, 'a11y');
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
  await fillPollEditor(page, question, ['First option', 'Second option', 'Third option']);
  await submitPollEditor(page, question);

  for (const colorScheme of schemes) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme-kind', colorScheme);
    expect(await axeFindings(page), `${colorScheme} poll view`).toEqual([]);
  }
});
