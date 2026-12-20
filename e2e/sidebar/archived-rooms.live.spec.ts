import { expect, test } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { chooseFromAccountMenu, loginWithPassword, waitForLoggedInShell } from '../helpers/auth';
import {
  addRoomToSpace,
  createPrivateRoom,
  createPrivateSpace,
  loginToMatrix,
  matrixFetch,
  setAccountData,
  setDirectAccountData,
} from '../helpers/matrix';

const setArchived = (
  homeserver: string,
  accessToken: string,
  userId: string,
  roomId: string,
  archived: boolean
) =>
  matrixFetch(
    homeserver,
    `/user/${encodeURIComponent(userId)}/rooms/${encodeURIComponent(
      roomId
    )}/account_data/io.mindroom.archived`,
    {
      method: 'PUT',
      accessToken,
      body: JSON.stringify({ archived }),
    }
  );

test.skip(!hasPrimaryCredentials(), 'Requires a local Matrix test account.');

for (const mobile of [false, true]) {
  test.describe(mobile ? 'mobile archive' : 'desktop archive', () => {
    test.use({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } });
    test('archives, opens without restoring, persists, and restores a room', async ({ page }) => {
      const homeserver = getHomeserver();
      const credentials = getPrimaryCredentials();
      const session = await loginToMatrix(homeserver, credentials.username, credentials.password);
      const prefix = mobile
        ? 'Archive room for notes from the juniper grove and the eastern trail'
        : 'Archive room';
      const name = `${prefix} ${Date.now()}`;
      const roomId = await createPrivateRoom(homeserver, session.accessToken, {
        name,
        topic: 'Archive test',
      });
      await setAccountData(
        homeserver,
        session.accessToken,
        session.userId,
        'io.mindroom.settings',
        {}
      );
      await loginWithPassword(page, { homeserver, ...credentials });
      await page.goto('/home/');
      await waitForLoggedInShell(page);
      const roomHeader = page
        .locator('header')
        .filter({ has: page.getByText(name, { exact: true }) });
      if (mobile) {
        await page.getByRole('link', { name, exact: true }).click();
        await roomHeader.getByRole('button').last().click();
      } else {
        await page.getByRole('link', { name, exact: true }).click({ button: 'right' });
      }
      await expect(page.getByRole('menuitem', { name: 'Leave Room', exact: true })).toBeVisible();
      await page.getByRole('menuitem', { name: 'Archive Room', exact: true }).click();
      await expect(page.getByRole('menuitem', { name: 'Archive Room', exact: true })).toHaveCount(
        0
      );
      await page.goto('/home/');
      await waitForLoggedInShell(page);
      await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0);
      const openArchives = async () => {
        await chooseFromAccountMenu(page, 'Settings');
        await page.getByRole('button', { name: 'Archived Rooms', exact: true }).click();
      };
      await openArchives();
      const archivedTitle = page.getByRole('button', { name, exact: true });
      const restore = page.getByRole('button', { name: `Restore ${name}`, exact: true });
      await expect(archivedTitle).toBeVisible();
      if (mobile) {
        await restore.scrollIntoViewIfNeeded();
        await expect(restore).toBeInViewport({ ratio: 1 });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const titleBox = (await archivedTitle.boundingBox())!;
        const restoreBox = (await restore.boundingBox())!;
        expect
          .soft(titleBox.x + titleBox.width, 'Title ends before Restore')
          .toBeLessThanOrEqual(restoreBox.x);
        const wrap = await archivedTitle.evaluate((button) => {
          const text = document.createTreeWalker(button, NodeFilter.SHOW_TEXT).nextNode()!;
          const range = document.createRange();
          range.selectNodeContents(text);
          const lines = Array.from(range.getClientRects());
          const box = button.getBoundingClientRect();
          return {
            rows: new Set(lines.map((line) => line.top)).size,
            fits: lines.every(
              (line) => line.right <= box.right + 1 && line.bottom <= box.bottom + 1
            ),
          };
        });
        expect(wrap.rows, 'Room name uses more than one line').toBeGreaterThan(1);
        expect(wrap.fits, 'Every line fits in the title button').toBe(true);
      }
      await page.screenshot({ path: test.info().outputPath('archived-rooms.png') });
      await archivedTitle.click();
      await expect(page).toHaveURL(new RegExp(encodeURIComponent(roomId)));
      await expect(page.getByRole('button', { name: 'Close archived rooms' })).toHaveCount(0);
      await expect(roomHeader).toBeVisible();
      const content = await matrixFetch<{ archived: boolean }>(
        homeserver,
        `/user/${encodeURIComponent(session.userId)}/rooms/${encodeURIComponent(
          roomId
        )}/account_data/io.mindroom.archived`,
        { accessToken: session.accessToken }
      );
      expect(content.archived).toBe(true);
      const membership = await matrixFetch<{ membership: string }>(
        homeserver,
        `/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(
          session.userId
        )}`,
        { accessToken: session.accessToken }
      );
      expect(membership.membership).toBe('join');
      await page.goto('/home/');
      await waitForLoggedInShell(page);
      await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0);
      await openArchives();
      await restore.click();
      await expect(archivedTitle).toHaveCount(0);
      await page.goto('/home/');
      await waitForLoggedInShell(page);
      await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
    });
  });
}

test('hides archived direct and space rooms and follows remote restore', async ({ page }) => {
  const homeserver = getHomeserver();
  const credentials = getPrimaryCredentials();
  const session = await loginToMatrix(homeserver, credentials.username, credentials.password);
  const suffix = Date.now();
  const name = `Archive space room ${suffix}`;
  const directName = `Archive DM ${suffix}`;
  const roomId = await createPrivateRoom(homeserver, session.accessToken, {
    name,
    topic: 'Archive test',
  });
  const directId = await createPrivateRoom(homeserver, session.accessToken, {
    name: directName,
    topic: 'Archive test',
    isDirect: true,
  });
  const spaceId = await createPrivateSpace(homeserver, session.accessToken, {
    name: `Archive space ${suffix}`,
    topic: 'Archive test',
  });
  await addRoomToSpace(homeserver, session.accessToken, spaceId, roomId);
  await setDirectAccountData(
    homeserver,
    session.accessToken,
    session.userId,
    '@archive-peer:example.org',
    directId
  );
  await setAccountData(homeserver, session.accessToken, session.userId, 'io.mindroom.settings', {});
  await setArchived(homeserver, session.accessToken, session.userId, roomId, true);
  await setArchived(homeserver, session.accessToken, session.userId, directId, true);
  await loginWithPassword(page, { homeserver, ...credentials });
  await page.goto('/direct/');
  await waitForLoggedInShell(page);
  await expect(page.getByRole('link', { name: directName })).toHaveCount(0);
  await page.goto(`/${encodeURIComponent(spaceId)}/`);
  await waitForLoggedInShell(page);
  await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0);
  await setArchived(homeserver, session.accessToken, session.userId, roomId, false);
  await setArchived(homeserver, session.accessToken, session.userId, directId, false);
  await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
  await page.goto('/direct/');
  await expect(page.getByRole('link', { name: directName })).toBeVisible();
});
