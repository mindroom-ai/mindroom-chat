import { expect, test } from '@playwright/test';
import {
  TIMEOUT,
  links,
  openLinkPicker,
  panel,
  row,
  seed,
  setupThreadLinkTest,
  threadId,
} from './threadLinkTestHelpers';

setupThreadLinkTest();
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test('selects a thread, reopens an encrypted pair and jumps from the phone sheet @webkit', async ({
  page,
}) => {
  const { anchor, printing, route } = await seed(page, true);
  await expect(links(page)).toHaveCount(0);
  const picker = await openLinkPicker(page);
  await picker.getByRole('searchbox').fill('printed trail map');
  await picker.getByRole('menuitemradio', { name: /Review the printed trail map/ }).tap();
  await picker.getByRole('button', { name: 'Link thread', exact: true }).tap();
  await expect(picker).toHaveCount(0, { timeout: TIMEOUT });
  await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
  await page.reload();
  await expect(row(page, anchor)).toBeVisible({ timeout: TIMEOUT });
  await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
  await links(page).tap();
  await expect(panel(page)).toBeVisible();
  const target = panel(page).getByRole('button', {
    name: /Review the printed trail map|Thread started/,
  });
  await target.tap();
  await expect.poll(() => threadId(page), { timeout: TIMEOUT }).toBe(printing);
  await expect(row(page, route)).toBeVisible({ timeout: TIMEOUT });
  await expect(panel(page)).toHaveCount(0);
  await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
});
