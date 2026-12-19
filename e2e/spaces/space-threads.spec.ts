import fs from 'node:fs/promises';
import path from 'node:path';
import {
  expect,
  test,
  type Browser,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from '@playwright/test';
import { attachFiles } from '../helpers/attachFiles';
import { loginWithPassword } from '../helpers/auth';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  createPrivateRoom,
  createPrivateSpace,
  createThreadFixture,
  joinRoom,
  matrixFetch,
  sendStateEvent,
  sendThreadInRoom,
} from '../helpers/matrix';
import { closeFilterPopover, openFilterFacet } from '../helpers/threadOverview';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';

const PASSWORD = 'space-threads-e2e-password';
const SPACE_NAME = 'Dev Workspace';
const CI_ROOM_NAME = 'Build Coordination';
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const SHOTS_DIR =
  process.env.CAPTURE_SHOTS === '1'
    ? (process.env.SPACE_THREADS_SHOTS ?? path.resolve(process.cwd(), 'tmp/space-threads-shots'))
    : undefined;

const DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};

test.use({ launchOptions: CHROMIUM_WITH_SCROLLBARS });

// A 48 px solid square PNG for synthetic room and user avatars.
const AVATAR_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAAQklEQVR4nO3OQQ0AIAwAsQlDBLKRhQuOR5MK6Jy9vjL5QEhISKgeCAkJCdUDISEhoXogJCQkVA+EhISE6oGQkNBjF21V9KbVaAsfAAAAAElFTkSuQmCC',
  'base64'
);

const uploadAvatar = async (accessToken: string): Promise<string> => {
  const response = await fetch(`${HOMESERVER}/_matrix/media/v3/upload?filename=avatar.png`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'image/png' },
    body: AVATAR_PNG,
  });
  if (!response.ok) throw new Error(`Avatar upload failed (${response.status})`);
  return ((await response.json()) as { content_uri: string }).content_uri;
};

const setUserProfile = async (
  user: DisposableUser,
  displayName: string,
  avatarUrl: string
): Promise<void> => {
  const base = `/profile/${encodeURIComponent(user.userId)}`;
  await matrixFetch(HOMESERVER, `${base}/displayname`, {
    method: 'PUT',
    accessToken: user.accessToken,
    body: JSON.stringify({ displayname: displayName }),
  });
  await matrixFetch(HOMESERVER, `${base}/avatar_url`, {
    method: 'PUT',
    accessToken: user.accessToken,
    body: JSON.stringify({ avatar_url: avatarUrl }),
  });
};

const expectAvatarImageLoaded = async (image: Locator) => {
  await expect(image).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(
      () =>
        image.evaluate((node) => {
          const el = node as HTMLImageElement;
          return el.complete && el.naturalWidth > 0;
        }),
      { timeout: 20_000 }
    )
    .toBe(true);
};

type SeededWorkspace = {
  user: DisposableUser;
  peer: DisposableUser;
  spaceId: string;
  platformSpaceId: string;
  designSpaceId: string;
  rooms: Record<'backend-api' | 'web-client' | 'infra-ops' | 'ci-runners', string>;
};

const seedWorkspace = async (): Promise<SeededWorkspace> => {
  const user = await registerDisposableUser(`spthreads_${RUN}`, PASSWORD);
  const peer = await registerDisposableUser(`spthreads_peer_${RUN}`, PASSWORD);
  const [userAvatarUrl, peerAvatarUrl, roomAvatarUrl] = await Promise.all([
    uploadAvatar(user.accessToken),
    uploadAvatar(peer.accessToken),
    uploadAvatar(user.accessToken),
  ]);
  await Promise.all([
    setUserProfile(user, 'Lead Engineer', userAvatarUrl),
    setUserProfile(peer, 'Peer Engineer', peerAvatarUrl),
  ]);

  const spaceId = await createPrivateSpace(HOMESERVER, user.accessToken, {
    name: SPACE_NAME,
    topic: 'Shared engineering rooms and active threads',
  });
  const platformSpaceId = await createPrivateSpace(HOMESERVER, user.accessToken, {
    name: 'Platform',
    topic: 'Infrastructure and build pipelines',
  });
  await addRoomToSpace(HOMESERVER, user.accessToken, spaceId, platformSpaceId);

  const designSpaceId = await createPrivateSpace(HOMESERVER, user.accessToken, {
    name: 'Design Studio',
    topic: 'Design systems and visual specs',
  });
  const brand = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: 'brand-kit',
    topic: 'Tokens and typography',
    rootBody: 'Typography scale adjustments',
    replyBody: 'Updated heading weights for compact views.',
    txnPrefix: 'space-threads',
  });
  await addRoomToSpace(HOMESERVER, user.accessToken, designSpaceId, brand.roomId);

  const backend = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: 'backend-api',
    topic: 'API services and storage',
    rootBody: 'Migrate session cache to Redis cluster',
    replyBody: 'Benchmark shows 35% lower p99 latency on staging.',
    txnPrefix: 'space-threads',
  });
  await sendStateEvent(HOMESERVER, user.accessToken, backend.roomId, 'm.room.avatar', '', {
    url: roomAvatarUrl,
  });
  await sendThreadInRoom(HOMESERVER, user.accessToken, backend.roomId, {
    rootBody: 'Rate limit middleware retry headers',
    replyBody: 'Added Retry-After header and unit tests.',
    txnPrefix: 'space-threads',
  });
  await addRoomToSpace(HOMESERVER, user.accessToken, spaceId, backend.roomId);

  const web = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: 'web-client',
    topic: 'Frontend UI and accessibility',
    rootBody: 'Keyboard navigation for command menu',
    replyBody: 'Arrow keys and Escape focus return are wired up.',
    invite: [peer.userId],
    txnPrefix: 'space-threads',
  });
  await joinRoom(HOMESERVER, peer.accessToken, web.roomId);
  await sendThreadInRoom(HOMESERVER, peer.accessToken, web.roomId, {
    rootBody: 'Compact card spacing audit',
    replyBody: 'Aligned chip heights across dark and light themes.',
    txnPrefix: 'space-threads',
  });
  await addRoomToSpace(HOMESERVER, user.accessToken, spaceId, web.roomId);

  const infra = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: 'infra-ops',
    topic: 'Deployments and reliability',
    rootBody: 'Blue-green deploy rollback checklist',
    replyBody: 'Verified automated health check gate on staging.',
    txnPrefix: 'space-threads',
  });
  await addRoomToSpace(HOMESERVER, user.accessToken, platformSpaceId, infra.roomId);

  const ci = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: CI_ROOM_NAME,
    topic: 'Build cache and CI jobs',
    rootBody: 'Cache build artifacts across runners',
    replyBody: 'Cut median CI job runtime by 40%.',
    txnPrefix: 'space-threads',
  });
  await addRoomToSpace(HOMESERVER, user.accessToken, platformSpaceId, ci.roomId);

  return {
    user,
    peer,
    spaceId,
    platformSpaceId,
    designSpaceId,
    rooms: {
      'backend-api': backend.roomId,
      'web-client': web.roomId,
      'infra-ops': infra.roomId,
      'ci-runners': ci.roomId,
    },
  };
};

const configureTheme = async (page: Page, themeId: 'dark-theme' | 'light-theme') => {
  await page.route('**/v1/local-mindroom/connections', (route) =>
    route.fulfill({ json: { connections: [] } })
  );
  await page.addInitScript((selectedTheme) => {
    const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
    localStorage.setItem(
      'settings',
      JSON.stringify({ ...settings, useSystemTheme: false, themeId: selectedTheme })
    );
  }, themeId);
};

const saveShot = async (page: Page, filename: string) => {
  if (!SHOTS_DIR) return;
  await expect(page.getByText('Catching up...'))
    .toBeHidden({ timeout: 10_000 })
    .catch(() => {});
  await fs.mkdir(SHOTS_DIR, { recursive: true });
  await page.evaluate(() => document.fonts?.ready);
  await page.screenshot({ path: path.join(SHOTS_DIR, filename) });
};

const openInContext = async (
  browser: Browser,
  options: BrowserContextOptions,
  themeId: 'dark-theme' | 'light-theme',
  user: DisposableUser
) => {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await configureTheme(page, themeId);
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: user.username,
    password: user.password,
  });
  return { context, page };
};

const spaceLinks = (page: Page) => {
  const nav = page.getByRole('navigation', { name: SPACE_NAME, exact: true });
  return {
    allThreads: nav.getByRole('link', { name: `All threads in ${SPACE_NAME}`, exact: true }),
    overview: nav.getByRole('link', { name: `Overview of ${SPACE_NAME}`, exact: true }),
  };
};

test.describe.serial('Space Threads overview', () => {
  let workspace: SeededWorkspace;

  test.beforeAll(async () => {
    test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
    workspace = await seedWorkspace();
  });

  test('merges space threads, combines Rooms and People, and routes new threads', async ({
    browser,
  }) => {
    const { context, page } = await openInContext(browser, DESKTOP, 'dark-theme', workspace.user);
    try {
      await page.goto(`/${encodeURIComponent(workspace.spaceId)}/lobby`);
      await expect(page.getByText('backend-api').first()).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText('web-client').first()).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText('infra-ops').first()).toBeVisible({ timeout: 20_000 });
      await saveShot(page, 'before-space-lobby.png');

      const threadsPage = page.locator('[data-space-threads-page]');
      const { allThreads, overview } = spaceLinks(page);
      await expect(allThreads).toHaveText('All threads');
      await expect(overview).toHaveText('Overview');
      await expect(overview).toHaveAttribute('aria-current', 'page');
      const [threadsBox, overviewBox] = await Promise.all([
        allThreads.boundingBox(),
        overview.boundingBox(),
      ]);
      expect(threadsBox!.y).toBeCloseTo(overviewBox!.y);
      expect(threadsBox!.x + threadsBox!.width).toBeLessThan(overviewBox!.x);

      await allThreads.click();
      await expect(threadsPage).toBeVisible({ timeout: 20_000 });
      await expect(allThreads).toHaveAttribute('aria-current', 'page');
      await expect(overview).not.toHaveAttribute('aria-current', 'page');

      // All four rooms' threads, including the Platform subspace, appear with room badges.
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeVisible({
        timeout: 20_000,
      });
      await expect(threadsPage.getByText('Keyboard navigation for command menu')).toBeVisible({
        timeout: 20_000,
      });
      await expect(threadsPage.getByText('Blue-green deploy rollback checklist')).toBeVisible({
        timeout: 20_000,
      });
      await expect(threadsPage.getByText('Cache build artifacts across runners')).toBeVisible({
        timeout: 20_000,
      });
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('4 rooms');
      await expect(page.locator('[data-space-thread-room-badge]')).toHaveCount(6);
      const toolbar = threadsPage.locator('[data-room-thread-overview]');
      const filtersButton = toolbar.locator('[data-filters-button]');
      await expect(filtersButton).toHaveAccessibleName('Filters');
      await saveShot(page, 'after-space-threads-dark.png');

      // Rooms shows the avatar image, icon fallbacks, and Platform subspace group.
      const backendRoomId = workspace.rooms['backend-api'];
      const webRoomId = workspace.rooms['web-client'];
      const infraRoomId = workspace.rooms['infra-ops'];
      const popover = await openFilterFacet(toolbar, 'Rooms');
      const roomsPanel = popover.locator('[data-room-filter-panel]');
      const roomOption = (id: string) => roomsPanel.locator(`[data-room-option="${id}"]`);
      const platformOption = roomsPanel.locator(
        `[data-subspace-option="${workspace.platformSpaceId}"]`
      );
      const platformCheckbox = platformOption.getByRole('checkbox');
      const webChip = toolbar.getByRole('button', {
        name: 'Remove filter: Include: web-client',
      });
      await expect(roomsPanel.locator('[data-room-option]')).toHaveCount(4);
      await expect(platformOption).toBeVisible();
      const filterAvatar = roomOption(backendRoomId).locator('img');
      await expectAvatarImageLoaded(filterAvatar);
      const backendAvatarSrc = (await filterAvatar.getAttribute('src'))!;
      await expect(
        page.locator(`[data-space-thread-room-badge="${backendRoomId}"] img`).first()
      ).toHaveAttribute('src', backendAvatarSrc);
      await expect(roomOption(webRoomId).locator('img')).toHaveCount(0);
      await expect(
        roomOption(webRoomId).locator(`[data-avatar-fallback-id="${webRoomId}"] svg`)
      ).toBeVisible();
      await expect(roomOption(infraRoomId).locator('img')).toHaveCount(0);
      await expect(
        roomOption(infraRoomId).locator(`[data-avatar-fallback-id="${infraRoomId}"] svg`)
      ).toBeVisible();
      await saveShot(page, 'after-space-threads-dropdown.png');

      // The Platform include stays selected while a room in it is excluded separately.
      await platformOption.click();
      await expect(filtersButton).toHaveAccessibleName('Filters 1');
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('2 of 4 rooms');
      await expect(platformCheckbox).toBeChecked();
      await expect(threadsPage.getByText('Blue-green deploy rollback checklist')).toBeVisible();
      await expect(threadsPage.getByText('Cache build artifacts across runners')).toBeVisible();
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeHidden();

      const excludeCI = roomsPanel.getByRole('button', {
        name: `Exclude: ${CI_ROOM_NAME}`,
        exact: true,
      });
      await excludeCI.click();
      await expect(excludeCI).toHaveAttribute('aria-pressed', 'true');
      await expect(filtersButton).toHaveAccessibleName('Filters 2');
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('1 of 4 rooms');
      await expect(platformCheckbox).toBeChecked();
      await expect(threadsPage.getByText('Cache build artifacts across runners')).toBeHidden();
      await expect(threadsPage.getByText('Blue-green deploy rollback checklist')).toBeVisible();

      await excludeCI.click();
      await expect(excludeCI).toHaveAttribute('aria-pressed', 'false');
      await expect(filtersButton).toHaveAccessibleName('Filters 1');
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('2 of 4 rooms');
      await expect(threadsPage.getByText('Cache build artifacts across runners')).toBeVisible();

      await popover.getByRole('button', { name: 'Clear', exact: true }).click();
      await expect(filtersButton).toHaveAccessibleName('Filters');
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('4 rooms');

      // Checking web-client downselects to 1 room, hides room badges, and retargets the composer.
      await roomOption(webRoomId).click();
      await expect(webChip).toBeVisible();
      await closeFilterPopover(toolbar);
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('1 of 4 rooms');
      await expect(threadsPage.getByText('Keyboard navigation for command menu')).toBeVisible();
      await expect(threadsPage.getByText('Compact card spacing audit')).toBeVisible();
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeHidden();
      await expect(threadsPage.getByText('Blue-green deploy rollback checklist')).toBeHidden();
      await expect(page.locator('[data-space-thread-room-badge]')).toHaveCount(0);
      await expect(page.locator('[data-space-composer="true"]')).toHaveAttribute(
        'data-space-composer-active-target',
        webRoomId
      );
      const singleDestination = page
        .locator('[data-composer-header]')
        .getByText('Post to:', { exact: true });
      await expect(singleDestination).toBeVisible();
      await page.setViewportSize({ width: 390, height: 800 });
      await expect(singleDestination).toBeHidden();
      await expect(
        page.getByRole('button', { name: 'Post to web-client', exact: true })
      ).toBeVisible();
      await page.setViewportSize({ width: 1280, height: 800 });
      await saveShot(page, 'after-space-threads-only.png');

      // Navigating out of All threads and back preserves the selected room.
      await overview.click();
      await expect(threadsPage).toBeHidden();
      await allThreads.click();
      await expect(threadsPage).toBeVisible({ timeout: 20_000 });
      await expect(filtersButton).toHaveAccessibleName('Filters 1');
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('1 of 4 rooms');
      await expect(threadsPage.getByText('Keyboard navigation for command menu')).toBeVisible();
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeHidden();

      // Clearing Rooms restores all four rooms and room badges.
      await openFilterFacet(toolbar, 'Rooms');
      await popover.getByRole('button', { name: 'Clear', exact: true }).click();
      await closeFilterPopover(toolbar);
      await expect(webChip).toHaveCount(0);
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('4 rooms');
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeVisible();
      await expect(threadsPage.getByText('Blue-green deploy rollback checklist')).toBeVisible();
      await expect(page.locator('[data-space-thread-room-badge]')).toHaveCount(6);

      // Header space switcher lists top-level spaces and indented subspaces and navigates cleanly.
      const switcherTrigger = page.locator('[data-space-switcher-button="true"]');
      await expect(switcherTrigger).toBeVisible();
      await switcherTrigger.click();
      await expect(page.locator('[data-space-switcher-menu="true"]')).toBeVisible();
      await expect(page.locator('[data-space-switcher-option]')).toHaveCount(3);
      await expect(
        page.locator(`[data-space-switcher-option="${workspace.spaceId}"]`)
      ).toHaveAttribute('aria-checked', 'true');
      await saveShot(page, 'after-space-threads-switcher.png');

      await page.locator(`[data-space-switcher-option="${workspace.platformSpaceId}"]`).click();
      await expect(threadsPage).toHaveAttribute(
        'data-space-threads-page',
        workspace.platformSpaceId
      );
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('2 rooms');
      await expect(threadsPage.getByText('Blue-green deploy rollback checklist')).toBeVisible();
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeHidden();

      await switcherTrigger.click();
      await page.locator(`[data-space-switcher-option="${workspace.designSpaceId}"]`).click();
      await expect(threadsPage.getByText('Typography scale adjustments')).toBeVisible({
        timeout: 20_000,
      });

      await switcherTrigger.click();
      await page.locator(`[data-space-switcher-option="${workspace.spaceId}"]`).click();
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('4 rooms');
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeVisible({
        timeout: 20_000,
      });

      // The People facet shows the authors from across the space and their avatars.
      await openFilterFacet(toolbar, 'People');
      const peoplePanel = popover.locator('[data-people-filter-panel]');
      await expect(peoplePanel.locator('[data-person-option]')).toHaveCount(2);
      const userOption = peoplePanel.locator(`[data-person-option="${workspace.user.userId}"]`);
      const peerOption = peoplePanel.locator(`[data-person-option="${workspace.peer.userId}"]`);
      await expect(userOption).toContainText('Lead Engineer');
      await expect(peerOption).toContainText('Peer Engineer');
      await expectAvatarImageLoaded(userOption.locator('img'));
      await expectAvatarImageLoaded(peerOption.locator('img'));
      await saveShot(page, 'after-space-threads-people-dropdown.png');

      await peerOption.click();
      await expect(threadsPage.getByText('Compact card spacing audit')).toBeVisible();
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeHidden();
      await expect(threadsPage.getByText('Keyboard navigation for command menu')).toBeHidden();
      await expect(threadsPage.getByText('Blue-green deploy rollback checklist')).toBeHidden();

      // The peer wrote only in web-client, so adding backend-api leaves no matching threads.
      await openFilterFacet(toolbar, 'Rooms');
      await roomOption(backendRoomId).click();
      await expect(filtersButton).toHaveAccessibleName('Filters 2');
      await expect(toolbar.locator('[data-thread-count]')).toHaveText('0');
      await popover.getByRole('button', { name: 'Clear', exact: true }).click();
      await closeFilterPopover(toolbar);
      await expect(filtersButton).toHaveAccessibleName('Filters');
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeVisible();
      await expect(threadsPage.getByText('Compact card spacing audit')).toBeVisible();
      await expect(threadsPage.getByText('Blue-green deploy rollback checklist')).toBeVisible();

      // Pick backend-api, then quick-switch the draft to infra-ops without retyping it.
      await page.setViewportSize({ width: 1160, height: 800 });
      const composer = page.locator('[data-space-composer]');
      const picker = composer.locator('[data-space-composer-picker] button');
      await picker.click();
      const backendDestination = page.getByRole('menuitemradio', {
        name: 'backend-api',
        exact: true,
      });
      await expect(backendDestination.locator('img')).toHaveAttribute('src', backendAvatarSrc);
      await backendDestination.click();
      await expect(picker).toHaveAccessibleName('Post to backend-api');
      await expect(picker.locator('img')).toHaveAttribute('src', backendAvatarSrc);

      const composerInput = composer.locator('[contenteditable="true"]');
      await composerInput.fill('Rotate staging TLS certificates');
      const recent = composer.getByRole('group', { name: 'Recent' });
      const label = recent.getByText(CI_ROOM_NAME, { exact: true });
      await expect
        .poll(() => label.evaluate((el) => el.scrollWidth - el.clientWidth), {
          message: 'the full Recent room name fits at 1160px',
        })
        .toBe(0);
      await recent.getByRole('button', { name: 'Post to infra-ops', exact: true }).click();
      await expect(composer).toHaveAttribute('data-space-composer-active-target', infraRoomId);
      await expect(
        recent.getByRole('button', { name: 'Post to backend-api' }).locator('img')
      ).toHaveAttribute('src', backendAvatarSrc);
      await expect(composerInput).toHaveText('Rotate staging TLS certificates');
      await composerInput.focus();
      await page.keyboard.press('Enter');

      // Navigates into the infra-ops room thread with the sent message visible.
      await expect(page).toHaveURL(new RegExp(encodeURIComponent(infraRoomId)), {
        timeout: 20_000,
      });
      const post = page.getByRole('main').getByText('Rotate staging TLS certificates').first();
      await expect(post).toBeVisible({ timeout: 20_000 });
    } finally {
      await context.close();
    }
  });

  test('renders cleanly in light theme', async ({ browser }) => {
    const light = await openInContext(browser, DESKTOP, 'light-theme', workspace.user);
    try {
      await light.page.goto(`/${encodeURIComponent(workspace.spaceId)}/threads`);
      const threadsPage = light.page.locator('[data-space-threads-page]');
      await expect(threadsPage).toBeVisible({
        timeout: 20_000,
      });
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeVisible({
        timeout: 20_000,
      });
      await expect(light.page.locator('[data-space-thread-room-badge]')).not.toHaveCount(0);
      await saveShot(light.page, 'after-space-threads-light.png');
    } finally {
      await light.context.close();
    }
  });

  test('renders cleanly in phone layout', async ({ browser }) => {
    const phone = await openInContext(
      browser,
      { ...PHONE, viewport: { width: 320, height: 700 } },
      'dark-theme',
      workspace.user
    );
    try {
      await phone.page.goto(`/${encodeURIComponent(workspace.spaceId)}/threads`);
      const threadsPage = phone.page.locator('[data-space-threads-page]');
      await expect(threadsPage).toBeVisible({
        timeout: 20_000,
      });
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeVisible({
        timeout: 20_000,
      });
      const composer = phone.page.locator('[data-space-composer]');
      await expect(composer.locator('[data-space-composer-picker] button')).toBeVisible();
      await expect(composer.getByRole('group', { name: 'Recent' })).toBeVisible();
      expect(await composer.evaluate((el) => el.scrollWidth)).toBe(
        await composer.evaluate((el) => el.clientWidth)
      );
      await saveShot(phone.page, 'after-space-threads-phone.png');

      await phone.page.locator('#phone-nav-menu-button').tap();
      const { allThreads, overview } = spaceLinks(phone.page);
      await expect(allThreads).toBeVisible();
      await expect(overview).toBeVisible();
      const [threadsBox, overviewBox] = await Promise.all([
        allThreads.boundingBox(),
        overview.boundingBox(),
      ]);
      expect(threadsBox!.y).toBeCloseTo(overviewBox!.y);
      expect(Math.min(threadsBox!.height, overviewBox!.height)).toBeGreaterThanOrEqual(44);
      await expect(allThreads).toHaveAttribute('aria-current', 'page');
      await expect(allThreads.locator('..')).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await phone.page.evaluate(() => document.fonts.ready.then(() => undefined));
      for (const [link, label] of [
        [allThreads, 'All threads'],
        [overview, 'Overview'],
      ] as const) {
        const row = (await link.locator('..').boundingBox())!;
        const target = (await link.boundingBox())!;
        expect.soft(row.height, `"${label}" paints at room-row height`).toBeCloseTo(36);
        expect(row.y + row.height / 2).toBeCloseTo(target.y + target.height / 2);
        const lines = await link.getByText(label, { exact: true }).evaluate((text) => {
          const range = document.createRange();
          range.selectNodeContents(text);
          return new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size;
        });
        expect.soft(lines, `"${label}" fits on one line at 320px`).toBe(1);
      }
      // Tap the real link just inside its top edge, outside the shorter painted row.
      await overview.tap({ position: { x: overviewBox!.width / 2, y: 1 } });
      await expect(phone.page).toHaveURL(/\/lobby\/?$/);
      await phone.page.locator('#phone-nav-menu-button').tap();
      await expect(overview).toHaveAttribute('aria-current', 'page');
      await expect(overview.locator('..')).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    } finally {
      await phone.context.close();
    }
  });

  test('keeps the picker and three avatar shortcuts in one row at 320px and 390px', async ({
    browser,
  }) => {
    const { user } = workspace;
    const spaceId = await createPrivateSpace(HOMESERVER, user.accessToken, { name: 'Studio' });
    const names = [
      'Start here',
      'Architecture and infrastructure planning for next quarter',
      'BookingAndCoordinationForTheDesignAndEngineeringWorkshopsProduction',
      'Lab',
    ] as const;
    await Promise.all(
      names.map(async (name) => {
        const roomId = await createPrivateRoom(HOMESERVER, user.accessToken, { name });
        await addRoomToSpace(HOMESERVER, user.accessToken, spaceId, roomId);
        if (name === names[0]) {
          await sendStateEvent(
            HOMESERVER,
            user.accessToken,
            roomId,
            'io.mindroom.thread_mode',
            '',
            {
              mode: 'thread',
            }
          );
        }
      })
    );
    const { page, context } = await openInContext(
      browser,
      { ...PHONE, viewport: { width: 320, height: 700 } },
      'dark-theme',
      user
    );
    try {
      await page.goto(`/${encodeURIComponent(spaceId)}/threads`);
      const composer = page.locator('[data-space-composer]');
      const picker = composer.locator('[data-space-composer-picker] button');
      await picker.tap();
      for (const name of [names[1], names[2]]) {
        const row = page.getByRole('menuitemradio', { name, exact: true });
        expect(
          await row.getByText(name, { exact: true }).evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const bounds = range.getBoundingClientRect();
            const { right, bottom } = el.closest('button')!.getBoundingClientRect();
            return (
              range.getClientRects().length > 1 && bounds.right <= right && bounds.bottom <= bottom
            );
          }),
          `the full destination ${name} wraps without clipping`
        ).toBe(true);
      }
      await page.getByRole('menuitemradio', { name: names[0], exact: true }).tap();
      const shortcuts = composer.getByRole('group', { name: 'Recent' });
      const buttons = shortcuts.getByRole('button');
      const clock = shortcuts.locator(':scope > [aria-hidden="true"] > svg');
      const postTo = composer.getByText('Post to:', { exact: true });
      const header = composer.locator('[data-composer-header]');
      const selectedName = picker.getByText(names[0], { exact: true });
      const selectedNameEms = () =>
        selectedName.evaluate(
          (el) => el.clientWidth / Number.parseFloat(getComputedStyle(el).fontSize)
        );
      const placeholder = composer.locator('[data-slate-placeholder]');
      const expectOneRow = async (avatarSize = 28) => {
        await expect(picker).toHaveAccessibleName(`Post to ${names[0]}`);
        await expect(buttons).toHaveCount(3);
        const pickerBox = (await picker.boundingBox())!;
        const bar = (await header.boundingBox())!;
        let previousRight = pickerBox.x + pickerBox.width;
        for (const button of await buttons.all()) {
          const box = (await button.boundingBox())!;
          expect(
            Math.abs(box.y + box.height / 2 - (pickerBox.y + pickerBox.height / 2)),
            'the picker and shortcuts share one row'
          ).toBeLessThan(1);
          expect(box.x).toBeGreaterThanOrEqual(previousRight);
          previousRight = box.x + box.width;
          expect(previousRight).toBeLessThanOrEqual(bar.x + bar.width);
          expect([box.width, box.height]).toEqual([44, 44]);
          const avatar = button.locator(':scope > [aria-hidden="true"]');
          await expect(avatar).toBeVisible();
          const avatarBox = (await avatar.boundingBox())!;
          if (avatarSize === 28) {
            expect([avatarBox.width, avatarBox.height]).toEqual([28, 28]);
          } else {
            expect(Math.min(avatarBox.width, avatarBox.height)).toBeGreaterThanOrEqual(avatarSize);
          }
          const tile = button.locator(':scope > [aria-hidden="true"] > :first-child');
          await expect(tile).toBeVisible();
          const tileBox = (await tile.boundingBox())!;
          expect(Math.min(tileBox.width, tileBox.height)).toBeGreaterThanOrEqual(avatarSize);
          expect(tileBox.x).toBeGreaterThanOrEqual(box.x);
          expect(tileBox.y).toBeGreaterThanOrEqual(box.y);
          expect(tileBox.x + tileBox.width).toBeLessThanOrEqual(box.x + box.width);
          expect(tileBox.y + tileBox.height).toBeLessThanOrEqual(box.y + box.height);
          expect(
            await button.evaluate((node) => {
              const { x, y, width, height } = node.getBoundingClientRect();
              const cx = x + width / 2;
              const cy = y + height / 2;
              const owns = (hit: Element | null) => hit?.closest('button') === node;
              const axes = [
                [1, 0],
                [-1, 0],
                [0, 1],
                [0, -1],
              ] as const;
              return axes.every(([dx, dy]) => {
                const hits = (offset: number) =>
                  document.elementsFromPoint(
                    cx + dx * (width / 2 + offset),
                    cy + dy * (height / 2 + offset)
                  );
                return owns(hits(-1)[0] ?? null) && !hits(1).some(owns);
              });
            }),
            'the native shortcut owns each inside edge and has no reach outside its box'
          ).toBe(true);
        }
      };
      const expectBalancedInsets = async (width: number) => {
        const card = (await header.locator('..').boundingBox())!;
        const tile = (await buttons
          .first()
          .locator(':scope > [aria-hidden="true"] > :first-child')
          .boundingBox())!;
        const actions = (await composer
          .getByRole('button', { name: 'More actions' })
          .boundingBox())!;
        const top = tile.y - card.y;
        const bottom = card.y + card.height - actions.y - actions.height;
        expect
          .soft(Math.abs(top - bottom), `visible insets at ${width}px (${top}px / ${bottom}px)`)
          .toBeLessThanOrEqual(2);
      };
      await expectOneRow();
      // The picker extends touch reach beyond its visible border box.
      expect(
        await picker.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return [-21.5, 21.5].every((dy) =>
            el.contains(document.elementFromPoint(x + width / 2, y + height / 2 + dy))
          );
        })
      ).toBe(true);
      await expectBalancedInsets(320);
      for (const name of names.slice(1)) {
        const button = shortcuts.getByRole('button', { name: `Post to ${name}`, exact: true });
        await expect(button).toHaveAttribute('title', name);
        await expect(button.getByText(name, { exact: true })).toBeHidden();
        await expect(button.getByText(name.charAt(0), { exact: true })).toBeVisible();
      }
      await expect(postTo).toBeHidden();
      await expect(shortcuts.getByText('Recent', { exact: true })).toBeHidden();
      await expect(clock).toBeVisible();
      expect(await selectedName.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(24);
      await shortcuts.getByRole('button', { name: `Post to ${names[1]}`, exact: true }).tap();
      await expect(picker).toHaveAccessibleName(`Post to ${names[1]}`);
      await expect(placeholder).toHaveText('Send a message...');
      await shortcuts.getByRole('button', { name: `Post to ${names[0]}`, exact: true }).tap();
      await expect(picker).toHaveAccessibleName(`Post to ${names[0]}`);

      await page.setViewportSize({ width: 390, height: 700 });
      await expect(postTo).toBeHidden();
      await expect(shortcuts.getByText('Recent', { exact: true })).toBeHidden();
      await expect(clock).toBeVisible();
      await expect(placeholder).toHaveText('New thread…');
      await expectOneRow();
      await expectBalancedInsets(390);

      await page.setViewportSize({ width: 320, height: 700 });
      // Page Zoom scales the root font size without changing the viewport.
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '150%';
      });
      expect(
        await selectedNameEms(),
        'the selected room has space for text, not just an ellipsis, at 150% Page Zoom'
      ).toBeGreaterThanOrEqual(2);
      await expect(clock).toBeHidden();
      // The shortcut caps the enlarged avatar at its native box.
      await expectOneRow(36);

      // Leave room below the enlarged headers and filters so only width hides shortcuts.
      await page.setViewportSize({ width: 480, height: 960 });
      // A 24px browser default at 150% Page Zoom also makes the inline 20px tile exceed 44px.
      await page.evaluate(() => document.documentElement.style.setProperty('font-size', '36px'));
      await expectOneRow(36);
      expect(await selectedNameEms()).toBeGreaterThanOrEqual(2);

      await page.setViewportSize({ width: 320, height: 960 });
      await expect(shortcuts).toBeHidden();
      expect((await picker.boundingBox())!.y - (await header.boundingBox())!.y).toBeCloseTo(18);
      await expect(picker).toHaveAccessibleName(`Post to ${names[0]}`);
      expect(await selectedNameEms()).toBeGreaterThanOrEqual(2);
    } finally {
      await context.close();
    }
  });

  test('keeps the locked phone destination caption while sending', async ({ browser }) => {
    const { user } = workspace;
    const spaceId = await createPrivateSpace(HOMESERVER, user.accessToken, { name: 'Studio' });
    const roomId = await createPrivateRoom(HOMESERVER, user.accessToken, { name: 'Notes' });
    await addRoomToSpace(HOMESERVER, user.accessToken, spaceId, roomId);
    // Room mode leaves the editor visible during a send instead of opening the pending thread.
    await sendStateEvent(HOMESERVER, user.accessToken, roomId, 'io.mindroom.thread_mode', '', {
      mode: 'room',
    });

    const { context, page } = await openInContext(browser, PHONE, 'dark-theme', user);
    try {
      // Hold the media request until the context closes so the send stays cancellable.
      await page.route('**/_matrix/media/*/upload**', () => undefined);
      await page.goto(`/${encodeURIComponent(spaceId)}/threads`);
      const composer = page.locator('[data-space-composer]');
      const header = composer.locator('[data-composer-header]');
      const picker = header.getByRole('button', { name: 'Post to Notes', exact: true });
      const caption = header.getByText('Post to:', { exact: true });
      await expect(picker).toBeVisible();
      await expect(caption).toBeHidden();

      await attachFiles(page, composer, 'notes.txt');
      await composer.getByRole('button', { name: 'Send message', exact: true }).tap();
      await expect(picker).toHaveCount(0);
      await expect(header.getByText('Notes', { exact: true })).toBeVisible();
      await expect(caption).toBeVisible();

      await composer
        .locator('[data-pending-submission]')
        .getByRole('button', { name: 'Cancel', exact: true })
        .tap();
      await expect(picker).toBeVisible();
      await expect(caption).toBeHidden();
    } finally {
      await context.close();
    }
  });

  for (const engine of ['chromium', 'webkit'] as const) {
    test(`keeps the same card in place after closing empty search (${engine})`, async ({
      browser,
    }) => {
      test.skip(engine === 'webkit' && !WEBKIT_EXECUTABLE, 'Playwright WebKit is not available');
      const webkit = engine === 'webkit' ? await launchWebKit() : undefined;
      const { context, page } = await openInContext(
        webkit ?? browser,
        { ...PHONE, viewport: { width: 390, height: 450 }, reducedMotion: 'reduce' },
        'dark-theme',
        workspace.user
      );
      try {
        await page.goto(`/${encodeURIComponent(workspace.spaceId)}/threads`);
        const main = page.getByRole('main');
        const list = main.locator('[data-space-threads-list]:visible');
        const bar = main.locator('[data-room-thread-overview]:visible');
        const search = bar.locator('[data-search-input]');
        const ready = async () => {
          await expect(list.locator('[data-thread-root-id]').first()).toBeVisible();
          await expect(list).not.toHaveAttribute('data-cards-pending');
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
        };
        await ready();
        await list.evaluate((el) => {
          el.scrollTop = 150;
        });
        const barBox = (await bar.boundingBox())!;
        const cardId = await list.evaluate(
          (el, edge) =>
            Array.from(el.querySelectorAll('[data-thread-root-id]'))
              .find((card) => card.getBoundingClientRect().top >= edge)
              ?.getAttribute('data-thread-root-id'),
          barBox.y + barBox.height
        );
        expect(cardId).toBeTruthy();
        const card = list.locator(`[data-thread-root-id=${JSON.stringify(cardId)}]`);
        const cardY = async () => (await card.boundingBox())!.y;
        const originalY = await cardY();
        const checkSearch = async () => {
          const before = await cardY();
          const collapsedHeight = (await bar.boundingBox())!.height;
          await bar.locator('[data-search-toggle]').tap();
          await expect(search).toBeFocused();
          await expect(search).toHaveValue('');
          const growth = (await bar.boundingBox())!.height - collapsedHeight;
          expect(growth).toBeGreaterThan(0);
          await expect
            .poll(cardY, { message: 'opening search moves the card by the toolbar growth' })
            .toBeCloseTo(before + growth, 0);
          await search.press('Escape');
          await expect(search).toHaveCount(0);
          await expect
            .poll(cardY, { message: 'closing search returns the card to its original place' })
            .toBeCloseTo(before, 0);
        };
        await checkSearch();

        await page.locator('#phone-nav-menu-button').tap();
        await spaceLinks(page).overview.tap();
        await expect(page).toHaveURL(/\/lobby\/?$/);
        await page.goBack();
        await expect(page).toHaveURL(/\/threads\/?$/);
        await ready();
        await expect.poll(cardY).toBeCloseTo(originalY, 0);
        await checkSearch();
      } finally {
        await context.close();
        await webkit?.close();
      }
    });
  }

  const verifyReturnToSpaceThreads = async (
    browser: Browser,
    viewport: BrowserContextOptions,
    isPhone: boolean,
    shot: string
  ) => {
    const ciRoomId = workspace.rooms['ci-runners'];
    const { context, page } = await openInContext(browser, viewport, 'dark-theme', workspace.user);
    try {
      await page.goto(`/${encodeURIComponent(workspace.spaceId)}/threads`);
      const threadsPage = page.locator('[data-space-threads-page]');
      await expect(threadsPage).toBeVisible({ timeout: 20_000 });
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeVisible({
        timeout: 20_000,
      });

      const toolbar = threadsPage.locator('[data-room-thread-overview]');
      const filtersButton = toolbar.locator('[data-filters-button]');
      const rooms = await openFilterFacet(toolbar, 'Rooms');
      await rooms.locator(`[data-subspace-option="${workspace.platformSpaceId}"]`).click();
      await closeFilterPopover(toolbar);
      await expect(filtersButton).toHaveAccessibleName('Filters 1');
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('2 of 4 rooms');
      await expect(threadsPage.getByText('Blue-green deploy rollback checklist')).toBeVisible();
      await expect(threadsPage.getByText('Cache build artifacts across runners')).toBeVisible();
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeHidden();

      const threadCard = threadsPage.getByText('Cache build artifacts across runners');
      if (isPhone) await threadCard.tap();
      else await threadCard.click();

      await expect(page).toHaveURL(new RegExp(`${encodeURIComponent(ciRoomId)}.*threadId=`), {
        timeout: 20_000,
      });
      const banner = page.locator('[data-thread-context-banner="true"]');
      await expect(banner).toBeVisible({ timeout: 20_000 });
      await expect(
        page.locator(
          '[data-swipe-thread-stage], [data-swipe-stage], [data-swipe-hold-shield], [data-swipe-dim]'
        )
      ).toHaveCount(0, { timeout: 10_000 });

      const backButton = banner.getByRole('button', { name: 'Back', exact: true });
      if (isPhone) await backButton.tap();
      else await backButton.click();

      await expect(threadsPage).toHaveAttribute('data-space-threads-page', workspace.spaceId, {
        timeout: 20_000,
      });
      await expect(page).toHaveURL(/\/threads\/?$/, { timeout: 20_000 });
      await expect(
        page.locator(
          '[data-swipe-thread-stage], [data-swipe-stage], [data-swipe-hold-shield], [data-swipe-dim]'
        )
      ).toHaveCount(0, { timeout: 10_000 });
      await expect(filtersButton).toHaveAccessibleName('Filters 1');
      await expect(page.locator('[data-space-rooms-badge="true"]')).toHaveText('2 of 4 rooms');
      await expect(threadsPage.getByText('Blue-green deploy rollback checklist')).toBeVisible();
      await expect(threadsPage.getByText('Cache build artifacts across runners')).toBeVisible();
      await expect(threadsPage.getByText('Migrate session cache to Redis cluster')).toBeHidden();
      await expect(threadsPage.getByText('Keyboard navigation for command menu')).toBeHidden();
      await saveShot(page, shot);
    } finally {
      await context.close();
    }
  };

  test('returns to Space All threads with active room filter after opening a thread on desktop', async ({
    browser,
  }) => {
    await verifyReturnToSpaceThreads(
      browser,
      DESKTOP,
      false,
      'after-space-threads-return-desktop.png'
    );
  });

  test('returns to Space All threads with active room filter after opening a thread on phone', async ({
    browser,
  }) => {
    await verifyReturnToSpaceThreads(browser, PHONE, true, 'after-space-threads-return-phone.png');
  });
});
