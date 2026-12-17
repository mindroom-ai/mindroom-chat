import { expect, type Locator, type Page } from '@playwright/test';

export const openComposerMenu = async (page: Page, composer: Locator | Page = page) => {
  await composer.getByRole('button', { name: 'More actions', exact: true }).click();
  return page.getByRole('menu', { name: 'More actions', exact: true });
};

export const openAttachFiles = async (page: Page, composer: Locator | Page = page) => {
  const more = composer.getByRole('button', { name: 'More actions', exact: true });
  if (await more.isVisible()) {
    await (
      await openComposerMenu(page, composer)
    )
      .getByRole('menuitem', { name: 'Attach files', exact: true })
      .click();
  } else {
    // Home Ask still has a direct attachment button.
    await composer.getByRole('button', { name: 'Attach files', exact: true }).click();
  }
};

export const attachFiles = async (
  page: Page,
  composer: Locator,
  firstName: string,
  ...moreNames: string[]
) => {
  const chooser = page.waitForEvent('filechooser');
  await openAttachFiles(page, composer);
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
