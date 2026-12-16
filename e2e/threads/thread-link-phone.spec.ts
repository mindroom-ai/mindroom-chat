import { expect, test } from '@playwright/test';
import { DISPOSABLE_HOMESERVER as HS } from '../helpers/disposableAccounts';
import { sendStateEvent } from '../helpers/matrix';
import {
  TIMEOUT,
  links,
  login,
  openLinkPicker,
  panel,
  row,
  seedRooms,
  setupThreadLinkTest,
  threadId,
  threadPath,
} from './threadLinkTestHelpers';

setupThreadLinkTest();
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test('selects a thread, reopens an encrypted pair and jumps from the phone sheet @webkit', async ({
  page,
}) => {
  const { trail, launch, anchor, printing, route, user } = await seedRooms(true);
  const title =
    'Plan the spring events and write detailed instructions for everyone joining the workshop';
  await sendStateEvent(HS, user.accessToken, trail, 'io.mindroom.thread_summary', launch, {
    version: 1,
    summary: title,
    model: 'manual',
    pinned: true,
    generated_at: new Date().toISOString(),
  });
  await login(page, user);
  await page.goto(threadPath(trail, launch));
  await expect(row(page, anchor)).toBeVisible({ timeout: TIMEOUT });
  await expect(links(page)).toHaveCount(0);
  const picker = await openLinkPicker(page);
  await picker.getByRole('searchbox').fill('Map workshop');
  await picker.getByRole('menuitemradio', { name: /Untitled thread Map workshop · .*\d/ }).tap();
  await picker.getByRole('button', { name: 'Link thread', exact: true }).tap();
  await expect(picker).toHaveCount(0, { timeout: TIMEOUT });
  await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
  await page.reload();
  await expect(row(page, anchor)).toBeVisible({ timeout: TIMEOUT });
  await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
  await links(page).tap();
  await expect(panel(page)).toBeVisible();
  const target = panel(page).getByRole('button', {
    name: /Untitled thread Map workshop/,
  });
  await target.tap();
  await expect.poll(() => threadId(page), { timeout: TIMEOUT }).toBe(printing);
  await expect(row(page, route)).toBeVisible({ timeout: TIMEOUT });
  await expect(panel(page)).toHaveCount(0);
  await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
  await links(page).tap();
  const titled = panel(page).getByRole('button', { name: new RegExp(`^${title} Trail launch · `) });
  const unlink = panel(page).getByRole('button', { name: 'Unlink thread', exact: true });
  await expect(titled).toBeVisible({ timeout: TIMEOUT });
  await expect(unlink).toHaveText('Unlink thread');
  const [jump, action] = await Promise.all([titled.boundingBox(), unlink.boundingBox()]);
  if (!jump || !action) throw new Error('Missing linked title or unlink action');
  expect(action.height).toBeGreaterThanOrEqual(44);
  expect(action.x).toBeGreaterThanOrEqual(jump.x + jump.width);
  expect(Math.abs(action.y + action.height / 2 - (jump.y + jump.height / 2))).toBeLessThan(2);
});
