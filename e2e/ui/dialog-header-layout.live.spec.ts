/* eslint-disable no-await-in-loop -- Dialogs share a session and open sequentially. */
import { expect, test } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import { expectFloatingNavHeader } from '../helpers/glassVisual';
import { expectInsetScrollbar, expectScrollbarBounds } from '../helpers/insetScrollbar';
import { createPrivateRoom, loginToMatrix, matrixFetch, sendStateEvent } from '../helpers/matrix';
import { roomHeader, roomMoreOptions } from '../helpers/roomMenu';

for (const themeId of ['dark-theme', 'silver-theme']) {
  test(`dialog headers fit short views and virtual lists in ${themeId}`, async ({
    page,
  }, testInfo) => {
    test.skip(!hasPrimaryCredentials(), 'Local Matrix credentials required');
    const homeserver = getHomeserver();
    test.skip(
      !['localhost', '127.0.0.1', '[::1]'].includes(new URL(homeserver).hostname),
      'Local fixture only'
    );
    const credentials = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, credentials.username, credentials.password);
    let roomId: string | undefined;
    try {
      roomId = await createPrivateRoom(homeserver, session.accessToken, {
        name: 'Design studio',
        topic: 'Shared projects',
      });
      // Invite-only local identities exercise the real virtual list without registering accounts.
      await Promise.all(
        Array.from({ length: 32 }, (_, index) =>
          sendStateEvent(
            homeserver,
            session.accessToken,
            roomId!,
            'm.room.member',
            `@glass_guest_${index}:${session.userId.split(':').slice(1).join(':')}`,
            {
              membership: 'invite',
              displayname: `Studio guest ${String(index + 1).padStart(2, '0')}`,
            }
          )
        )
      );
      await page.setViewportSize({ width: 820, height: 620 });
      await page.addInitScript(
        (theme) =>
          localStorage.setItem(
            'settings',
            JSON.stringify({
              ...JSON.parse(localStorage.getItem('settings') ?? '{}'),
              useSystemTheme: false,
              themeId: theme,
              isPeopleDrawer: false,
            })
          ),
        themeId
      );
      await loginWithPassword(page, { homeserver, ...credentials });
      await page.goto(`/home/${encodeURIComponent(roomId)}`);
      const longTopic = Array.from(
        { length: 40 },
        (_, index) => `Project ${index + 1}: share ideas and review designs together.`
      ).join('\n\n');
      for (const [length, topic] of [
        ['short', 'Shared projects'],
        ['long', longTopic],
      ] as const) {
        await sendStateEvent(homeserver, session.accessToken, roomId, 'm.room.topic', '', {
          topic,
        });
        await roomHeader(page).getByRole('button', { name: topic, exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Design studio', exact: true });
        const header = dialog.locator('header');
        const scroll = header.locator('xpath=ancestor::*[@data-y-scrollbar-width][1]');
        await expect(scroll).toBeVisible();
        await scroll.evaluate((element) => {
          element.scrollTop = 230;
        });
        await expectFloatingNavHeader(header, { inheritsPanelTint: true });
        const bounds = (await scroll.boundingBox())!;
        expect(bounds.y).toBeGreaterThanOrEqual(0);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(621);
        if (length === 'short') expect(bounds.height).toBeLessThan(200);
        else {
          expect(await scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(200);
          await expectInsetScrollbar(page, scroll, header);
        }
        await page.mouse.move(2, 2);
        await page.screenshot({ path: testInfo.outputPath(`topic-${length}.png`), scale: 'css' });
        await dialog.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(dialog).toBeHidden();
      }
      // Phones read the topic in General, not from the room header.
      await page.setViewportSize({ width: 390, height: 620 });
      await expect(
        roomHeader(page).getByRole('button', { name: longTopic, exact: true })
      ).toHaveCount(0);
      await roomMoreOptions(page).click();
      await page.getByRole('menuitem', { name: 'Room Settings', exact: true }).click();
      const roomSettings = page.getByRole('dialog');
      await roomSettings.getByRole('button', { name: 'General', exact: true }).click();
      await expect(roomSettings.getByText(longTopic, { exact: true })).toBeVisible();
      await roomSettings.getByRole('button', { name: 'Back', exact: true }).click();
      await roomSettings.getByRole('button', { name: 'Members', exact: true }).click();
      const header = roomSettings
        .locator('header')
        .filter({ has: page.getByText('1 Member', { exact: true }) });
      const scroll = header.locator('xpath=ancestor::*[@data-y-scrollbar-width][1]');
      await scroll.getByRole('button', { name: 'Joined', exact: true }).click();
      await page.getByRole('menuitemradio', { name: 'Invited', exact: true }).click();
      await expect(scroll.getByRole('button', { name: /Studio guest 01/ })).toBeVisible();
      await scroll.evaluate((element) => {
        element.scrollTop = 500;
      });
      await expectFloatingNavHeader(header, { inheritsPanelTint: true });
      await expectScrollbarBounds(scroll, header);
      // Scroll through estimated virtual rows so their real heights are measured.
      await expect(async () => {
        await scroll.evaluate((element) => {
          element.scrollTop += 250;
        });
        await expect(scroll.getByRole('button', { name: /Studio guest 32/ })).toBeInViewport({
          ratio: 1,
          timeout: 500,
        });
      }).toPass({ timeout: 10000, intervals: [100] });
      await scroll.getByRole('scrollbar').press('End');
      await expect(scroll.getByRole('button', { name: /Studio guest 32/ })).toBeInViewport({
        ratio: 1,
      });
      const search = scroll.getByRole('textbox');
      await search.fill('Studio guest 32');
      await expect(scroll.getByRole('button', { name: /Studio guest 32/ })).toBeVisible();
      await search.fill('');
      await scroll.getByRole('scrollbar').press('Home');
      await expect(scroll.getByRole('button', { name: /Studio guest 01/ })).toBeVisible();
      await scroll.evaluate((element) => {
        element.scrollTop = 180;
      });
      await page.mouse.move(2, 2);
      await page.screenshot({ path: testInfo.outputPath('settings-members.png'), scale: 'css' });
      await page.keyboard.press('Escape');
      await page.goto('/home/');
      await chooseFromAccountMenu(page, 'Settings');
      await page.getByRole('button', { name: 'Chats', exact: true }).click();
      await page.getByRole('button', { name: 'Select', exact: true }).click();
      const packsHeader = page
        .locator('header')
        .filter({ has: page.getByText('Room Packs', { exact: true }) });
      await expectFloatingNavHeader(packsHeader, { inheritsPanelTint: true });
      await page.screenshot({ path: testInfo.outputPath('room-packs.png'), scale: 'css' });
    } finally {
      const cleanup = await Promise.allSettled([
        (async () => {
          if (!roomId) return;
          await matrixFetch(homeserver, `/rooms/${encodeURIComponent(roomId)}/leave`, {
            method: 'POST',
            accessToken: session.accessToken,
            body: '{}',
          });
          await matrixFetch(homeserver, `/rooms/${encodeURIComponent(roomId)}/forget`, {
            method: 'POST',
            accessToken: session.accessToken,
            body: '{}',
          });
        })(),
      ]);
      expect
        .soft(
          cleanup.filter((result) => result.status === 'rejected'),
          'Fixture cleanup'
        )
        .toEqual([]);
    }
  });
}
