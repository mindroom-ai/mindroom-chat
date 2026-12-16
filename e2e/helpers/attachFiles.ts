import { expect, type Locator, type Page } from '@playwright/test';

export const attachFiles = async (
  page: Page,
  composer: Locator,
  firstName: string,
  ...moreNames: string[]
) => {
  const chooser = page.waitForEvent('filechooser');
  const more = composer.getByRole('button', { name: 'More actions', exact: true });
  if (await more.isVisible()) {
    await more.click();
    await page.getByRole('menuitem', { name: 'Attach files', exact: true }).click();
  } else {
    await composer.getByRole('button', { name: 'Attach files', exact: true }).click();
  }
  await (
    await chooser
  ).setFiles(
    [firstName, ...moreNames].map((name) => ({
      name,
      mimeType: 'text/plain',
      buffer: Buffer.from('Example file contents.'),
    }))
  );
  await expect(composer.getByText(firstName, { exact: true })).toBeVisible();
};
