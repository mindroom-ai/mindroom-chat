import { expect, type Locator, type Page } from '@playwright/test';

export const threadCard = (page: Page, rootId: string): Locator =>
  page.locator(`[data-thread-root-id="${rootId}"]`);

export const openThreadCardMenu = async (page: Page, rootId: string) => {
  await threadCard(page, rootId).click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Thread options' });
  await expect(menu).toBeVisible();
  return menu;
};
