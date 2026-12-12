import { expect, type Locator, type Page } from '@playwright/test';

export const sendComposerFiles = async (
  page: Page,
  footer: Locator,
  uploads: { name: string; mimeType: string; buffer: Buffer }[],
  caption?: string
) => {
  const more = footer.getByRole('button', { name: 'More actions', exact: true });
  const chooser = page.waitForEvent('filechooser');
  if (await more.isVisible()) {
    await more.click();
    await page.getByRole('menuitem', { name: 'Attach files', exact: true }).click();
  } else {
    await footer.getByRole('button', { name: 'Attach files', exact: true }).click();
  }
  await (await chooser).setFiles(uploads);
  await expect(footer.getByText(uploads[0]!.name, { exact: true })).toBeVisible();
  if (caption) await footer.locator('[data-editable-name="RoomInput"]').fill(caption);
  await footer.getByRole('button', { name: 'Send message', exact: true }).click();
};
