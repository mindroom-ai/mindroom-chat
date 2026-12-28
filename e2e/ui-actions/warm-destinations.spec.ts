import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { matrixFetch } from '../helpers/matrix';

type NativeLinksModule = typeof import('../../src/app/native/nativeUniversalLinks');

const NATIVE_LINKS_MODULE = '/src/app/native/nativeUniversalLinks.ts';
const appearancePath = '/ui/settings/appearance?setting=messageSpacing';
const connectionsPath = '/ui/connections/overview';

test.use({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', locale: 'en-US' });

const signIn = async (page: Page, displayName?: string) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const user = await registerDisposableUser(`dest_warm_${randomUUID().slice(0, 8)}`, randomUUID());
  if (displayName) {
    await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(user.userId)}/displayname`, {
      method: 'PUT',
      accessToken: user.accessToken,
      body: JSON.stringify({ displayname: displayName }),
    });
  }
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
};

// Substitute for the OS handoff, using the module instance mounted by the dev server's app.
const openWarmLink = (page: Page, appPath: string) =>
  page.evaluate(
    async ({ path, link }) => {
      const { openUniversalLinkPath } = (await import(path)) as NativeLinksModule;
      openUniversalLinkPath(link);
    },
    { path: NATIVE_LINKS_MODULE, link: appPath }
  );

const unfinishedWork = (page: Page) =>
  page.getByRole('status').filter({
    hasText: 'Finish or cancel your current work, then try again.',
  });

test('a warm Appearance link preserves a display name draft', async ({ page }) => {
  await signIn(page, 'Saved name');
  await chooseFromAccountMenu(page, 'Settings');
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await settings.getByRole('button', { name: 'Account', exact: true }).click();
  const displayName = settings.getByRole('textbox', { name: 'Display Name', exact: true });
  await expect(displayName).toHaveValue('Saved name');
  await displayName.fill('Unsaved display name');
  const notice = unfinishedWork(page);
  await openWarmLink(page, appearancePath);
  await expect(notice).toBeVisible();
  await expect(displayName).toHaveValue('Unsaved display name');
  await notice.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(notice).toHaveCount(0);
  await expect(displayName).toHaveValue('Unsaved display name');

  await settings.getByRole('button', { name: 'Back', exact: true }).click();
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(settings).toHaveCount(0);

  await openWarmLink(page, appearancePath);
  await expect(settings.locator('[data-setting-id="messageSpacing"]')).toHaveAttribute(
    'data-settings-highlight',
    ''
  );
});

for (const route of ['/home/create/', '/direct/create/'] as const) {
  test(`a warm Connections link preserves unfinished work on ${route}`, async ({ page }) => {
    await signIn(page);
    await page.goto(route);
    const room = route === '/home/create/';
    const name = room
      ? page.getByRole('textbox', { name: 'Name', exact: true })
      : page.getByPlaceholder('Search users or enter a user ID');
    const draft = room ? 'Planning room' : '@unfinished:example.org';
    const topic = page.getByRole('textbox', { name: 'Topic (Optional)', exact: true });
    await name.fill(draft);
    if (room) await topic.fill('Plans for the new room');

    await openWarmLink(page, connectionsPath);
    await expect(unfinishedWork(page)).toBeVisible();
    await expect(page).toHaveURL(route);
    await expect(name).toHaveValue(draft);
    if (room) await expect(topic).toHaveValue('Plans for the new room');

    await name.clear();
    if (room) await topic.clear();
    await openWarmLink(page, connectionsPath);
    await expect(page).toHaveURL(/\/manage-connections\/\?view=overview$/);
  });
}
