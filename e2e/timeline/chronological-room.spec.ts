import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  joinRoom,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';

test('a chronological room keeps tools recoverable and renders rich messages in place', async ({
  page,
}, testInfo) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  const reader = await registerDisposableUser(`room_reader_${Date.now()}`, 'workshop-sample-login');
  const agent = await registerAgentAccount(HOMESERVER, 'workshop_helper');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Workshop planning',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const list = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Workshop references\n- Venue notes\n- Drawing guide\n\nBring a spare pencil.',
    format: 'org.matrix.custom.html',
    formatted_body:
      '<p>Workshop references</p><p>- <a href="https://example.org/venue">Venue notes</a></p>' +
      '<p>- <a href="https://example.org/guide">Drawing guide</a></p>' +
      '<blockquote><p>Bring a spare pencil.</p></blockquote>',
  });
  const mention = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: '@here, the workshop starts at noon.',
    format: 'org.matrix.custom.html',
    formatted_body: '<p>@room, the workshop starts at noon.</p>',
    'm.mentions': { room: true },
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedSettings(page, { useSystemTheme: false, themeId: 'dark-theme' });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  const route = `/home/${encodeURIComponent(roomId)}/`;
  await seedRoomOverviewState({
    page,
    roomId,
    userId: reader.userId,
    viewMode: 'threaded',
    filterState: { ...createDefaultThreadFilterState(), sortBy: 'natural' },
  });
  await page.goto(route);
  const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
  const linkList = row(list).getByRole('list');
  await expect(linkList.getByRole('listitem')).toHaveCount(2);
  await expect(linkList).toHaveCSS('list-style-type', 'disc');
  await expect(linkList.getByRole('link', { name: 'Venue notes' })).toHaveCSS(
    'text-decoration-line',
    'underline'
  );
  await expect(row(mention).locator('[data-room-mention]')).toHaveText('@here');
  await expect(page.getByRole('separator', { name: 'Today' })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('workshop-threads.png'),
    animations: 'disabled',
  });

  const bar = page.locator('[data-room-thread-overview]');
  const toggle = page.locator('[data-thread-filter-bar-toggle]').filter({ visible: true });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(bar).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+f');
  await expect(bar.locator('[data-search-input]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await toggle.click();
  await expect(bar.getByText('Natural', { exact: true })).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(bar.locator('[data-time-filter-button]')).toBeVisible();
  await toggle.click();
  await expect(bar).toHaveCount(0);
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(bar).toHaveCount(0);

  const classic = await page.context().newPage();
  await classic.goto(route);
  await seedRoomOverviewState({
    page: classic,
    roomId,
    userId: reader.userId,
    viewMode: 'classic',
  });
  await classic.reload();
  const footer = classic.locator('[data-room-footer]');
  await expect
    .poll(
      async () => {
        const text = await footer.locator('[data-editable-name="RoomInput"]').boundingBox();
        const record = await footer
          .getByRole('button', { name: 'Record voice message', exact: true })
          .boundingBox();
        return !!text && !!record && record.y >= text.y + text.height - 1;
      },
      { message: 'Classic puts the recording action below the empty text box' }
    )
    .toBe(true);
  await expect(classic.locator('[data-room-mention]')).toHaveText('@here');
  await expect(classic.locator('[data-room-thread-overview]')).toHaveCount(0);

  await classic.keyboard.press('ControlOrMeta+f');
  const find = classic.getByRole('search', { name: 'Find in conversation' });
  const query = find.getByRole('searchbox');
  await expect(query).toBeFocused();
  await query.fill('@here');
  await expect(find.getByText('1 of 1', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      classic
        .locator(`[data-message-id="${mention}"] [data-room-mention]`)
        .evaluate((pill) =>
          [...(CSS.highlights.get('mindroom-find-active') ?? [])].some(
            (range) => range.toString() === '@here' && pill.contains(range.startContainer)
          )
        )
    )
    .toBe(true);
  await query.fill('@room');
  await expect(find.getByText('No matches', { exact: true })).toBeVisible();
});
