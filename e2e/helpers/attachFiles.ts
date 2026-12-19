import { expect, type FileChooser, type Locator, type Page } from '@playwright/test';

export const openComposerMenu = async (page: Page, composer: Locator | Page = page) => {
  await composer.getByRole('button', { name: 'More actions', exact: true }).click();
  return page.getByRole('menu', { name: 'More actions', exact: true });
};

export const setComposerFiles = async (
  page: Page,
  files: Parameters<FileChooser['setFiles']>[0],
  composer: Locator | Page = page
) => {
  const more = composer.getByRole('button', { name: 'More actions', exact: true });
  // Home Ask has a direct attachment button instead of More actions.
  const direct = composer.getByRole('button', { name: 'Attach files', exact: true });
  await more.or(direct).filter({ visible: true }).first().waitFor();
  const attach = (await more.isVisible())
    ? (await openComposerMenu(page, composer)).getByRole('menuitem', {
        name: 'Attach files',
        exact: true,
      })
    : direct;
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), attach.click()]);
  await chooser.setFiles(files);
};

export const attachFiles = async (
  page: Page,
  composer: Locator,
  firstName: string,
  ...moreNames: string[]
) => {
  await setComposerFiles(
    page,
    [firstName, ...moreNames].map((name) => ({
      name,
      mimeType: 'text/plain',
      buffer: Buffer.from('Example file contents.'),
    })),
    composer
  );
  await expect(composer.getByText(firstName, { exact: true })).toBeVisible();
};
