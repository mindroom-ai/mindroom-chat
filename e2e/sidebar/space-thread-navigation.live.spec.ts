import { expect, test } from '@playwright/test';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { loginWithPassword } from '../helpers/auth';
import {
  addRoomToSpace,
  createDefaultThreadFilterState,
  createPrivateSpace,
  createThreadFixture,
  seedRoomOverviewState,
} from '../helpers/matrix';
import { openPaletteHistory, paletteHistoryThread } from '../helpers/paletteShortcut';
import { openThreadsCategory } from '../helpers/threadsCategory';

test('thread navigation retains the selected space', async ({ page }, testInfo) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${homeserver}`);
  const session = await registerDisposableUser(
    `space_thread_nav_${Date.now().toString(36)}`,
    'space-threads-spec'
  );
  const fixture = await createThreadFixture(homeserver, session.accessToken, {
    name: 'Space navigation room',
    topic: 'Local selected-space thread navigation regression fixture',
    rootBody: 'Keep this thread in its space',
    replyBody: 'Thread navigation regression fixture',
    txnPrefix: 'space-thread-navigation',
  });
  const spaceId = await createPrivateSpace(homeserver, session.accessToken, {
    name: 'Thread navigation space',
    topic: 'Local selected-space thread navigation regression fixture',
  });
  await addRoomToSpace(homeserver, session.accessToken, spaceId, fixture.roomId);

  await loginWithPassword(page, { homeserver, ...session });
  await seedRoomOverviewState({
    page,
    roomId: fixture.roomId,
    userId: session.userId,
    viewMode: 'compact',
    filterState: createDefaultThreadFilterState(),
  });
  const roomPath = `/${encodeURIComponent(spaceId)}/${encodeURIComponent(fixture.roomId)}`;
  await page.goto(roomPath);
  const panel = page.getByTestId('resizable-page-nav');
  const spaceHeader = panel
    .locator('header')
    .getByText('Thread navigation space', { exact: true });
  const roomLink = panel.getByRole('link', { name: 'Space navigation room', exact: true });
  const assertSpace = async () => {
    await expect(spaceHeader).toBeVisible();
    await expect(roomLink).toHaveAttribute('href', roomPath);
    expect(new URL(page.url()).pathname).toBe(roomPath);
    expect(new URL(page.url()).searchParams.get('threadId')).toBe(fixture.rootId);
    await expect(page.locator('[data-thread-context-banner]')).toBeVisible();
    await expect(page.getByText(fixture.replyBody, { exact: true })).toBeVisible();
  };

  await openThreadsCategory(page);
  await page
    .getByTestId('thread-nav-list')
    .getByRole('button', { name: /^Open thread: Keep this thread in its space/ })
    .click();
  await assertSpace();

  await page.goto(roomPath);
  await page.locator(`[data-thread-root-id="${fixture.rootId}"]`).click();
  await assertSpace();

  await page.goto(roomPath);
  await expect(panel.getByRole('button', { name: 'Find anything' })).toBeVisible();
  await openPaletteHistory(page);
  await paletteHistoryThread(page, fixture.roomId, fixture.rootId).click();
  await assertSpace();
  await page.screenshot({ path: testInfo.outputPath('space-retained.png') });
});
