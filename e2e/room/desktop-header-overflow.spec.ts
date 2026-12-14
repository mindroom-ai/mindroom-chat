import { expect, test } from '@playwright/test';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';
import { matrixFetch, sendStateEvent } from '../helpers/matrix';
import { roomHeader, roomMoreOptions } from '../helpers/roomMenu';
import { openPanel, openPanelRoom, panelLocator, widthOf } from '../helpers/sidePanels';

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'ignoreErrors' }));

test('room identity and actions fit beside a wide desktop side panel', async ({
  context,
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Needs the disposable homeserver.');
  test.setTimeout(90_000);
  const room = await openPanelRoom(context, page);
  const powers = await matrixFetch<{ users: Record<string, number> }>(
    HOMESERVER,
    `/rooms/${encodeURIComponent(room.roomId)}/state/m.room.power_levels`,
    { accessToken: room.viewer.accessToken }
  );
  await sendStateEvent(
    HOMESERVER,
    room.viewer.accessToken,
    room.roomId,
    'm.room.power_levels',
    '',
    {
      ...powers,
      users: { ...powers.users, [room.agent.userId]: 50 },
    }
  );
  await sendStateEvent(
    HOMESERVER,
    room.agent.accessToken,
    room.roomId,
    'com.mindroom.scheduled.task',
    'reminder',
    {
      status: 'pending',
      workflow: JSON.stringify({ thread_id: room.rootId, description: 'Send a reminder' }),
    }
  );
  await sendStateEvent(
    HOMESERVER,
    room.viewer.accessToken,
    room.roomId,
    'm.room.pinned_events',
    '',
    {
      pinned: [room.rootId],
    }
  );
  await openPanel(page, room, 'subagents');
  await openPanel(page, room, 'computer');

  const header = roomHeader(page);
  const title = header.getByRole('heading', { level: 1 });
  const avatar = header.locator(':scope > :first-child > :first-child');
  const schedules = header.getByRole('button', { name: 'Scheduled tasks (1)', exact: true });
  const pins = header.getByRole('button', { name: 'Pinned Messages', exact: true });
  const more = roomMoreOptions(page);
  const splitter = panelLocator(page, 'computer').getByRole('separator');
  const checkFit = async () => {
    const [photo, task, name, menu, banner] = await Promise.all(
      [avatar, schedules, title, more, header].map((locator) => locator.boundingBox())
    );
    if (!photo || !task || !name || !menu || !banner) return null;
    return {
      avatarBeforeSchedules: photo.x + photo.width <= task.x,
      nameBeforeSchedules: name.x + name.width <= task.x,
      nameHasSpace: name.width >= 64,
      moreInsideHeader: menu.x + menu.width <= banner.x + banner.width,
    };
  };

  await splitter.press('Home');
  await expect(schedules).toBeVisible();
  await expect(pins).toBeVisible();
  await splitter.press('End');
  await expect.poll(() => widthOf(header)).toBeLessThanOrEqual(360);
  expect(await widthOf(header)).toBeGreaterThanOrEqual(320);
  const fit = () =>
    expect.poll(checkFit).toEqual({
      avatarBeforeSchedules: true,
      nameBeforeSchedules: true,
      nameHasSpace: true,
      moreInsideHeader: true,
    });
  await fit();
  await schedules.click();
  await expect(page.getByRole('dialog', { name: 'Scheduled tasks', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pins).toHaveCount(0);
  await more.click();
  await page.getByRole('menuitem', { name: 'Pinned Messages', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Pinned Messages', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();

  // Trackpad zoom changes the room header's rem sizes without a window resize.
  await header.dispatchEvent('wheel', { ctrlKey: true, deltaY: -1000, bubbles: true });
  await expect(page.locator('html')).toHaveCSS('font-size', '19.2px');
  await fit();
  await expect(header.getByRole('button', { name: 'Start a call', exact: true })).toBeVisible();
  await header.dispatchEvent('wheel', { ctrlKey: true, deltaY: 1000, bubbles: true });
  await expect(page.locator('html')).toHaveCSS('font-size', '16px');
  await splitter.press('Home');
  await expect(pins).toBeVisible();

  // The room list's filter toggle also overflows. Choosing it with the keyboard opens no popup.
  await page.goto(`/home/${encodeURIComponent(room.roomId)}`);
  const filters = header.getByRole('button', { name: 'Thread filters', exact: true });
  await expect(filters).toBeVisible();
  await openPanel(page, room, 'computer');
  await splitter.press('End');
  await expect(filters).toHaveCount(0);
  await more.press('Enter');
  const filterEntry = page.getByRole('menuitemcheckbox', { name: 'Thread filters', exact: true });
  await filterEntry.focus();
  await expect(filterEntry).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(filterEntry).toHaveCount(0);
  await expect(more).toBeFocused();
});
