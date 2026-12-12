import { expect, type Page } from '@playwright/test';

/**
 * Ensures the Live threads dock is open without closing it if already open by default.
 */
export const openThreadsCategory = async (page: Page): Promise<void> => {
  const toggle = page.locator('button[data-category-id="mindroom|threads"]');
  await expect(toggle).toBeVisible({ timeout: 60_000 });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
};
