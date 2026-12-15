import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HS,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { sendRoomMessage, sendStateEvent, threadRelation } from '../helpers/matrix';

const PASSWORD = 'thread-links-spec-password';
export const TIMEOUT = 50_000;
const LAUNCH = 'Plan the coastal trail launch';
const ANCHOR = 'Check the bridge detour before launch.';
export const MAP = 'Review the printed trail map';
export const MAP_REPLY = 'Mark the route past the old mill.';
export const BRANCH = 'Check the bridge detour on foot';
export const links = (page: Page) => page.locator('[data-linked-threads]');
export const panel = (page: Page) =>
  page.getByRole('dialog', { name: 'Linked threads', exact: true });
export const row = (page: Page, id: string) =>
  page.getByTestId('thread-column').locator(`[data-message-id="${id}"]`);
export const threadPath = (roomId: string, rootId: string) =>
  `/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`;

export async function openLinkPicker(page: Page) {
  await page
    .getByTestId('thread-column')
    .getByRole('button', { name: 'Thread options', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Link a thread…' }).click();
  return page.getByRole('dialog', { name: 'Link a thread…' });
}

export async function pasteThreadLink(picker: Locator, href: string) {
  await picker.getByLabel('Or paste a thread link').fill(href);
  await picker.getByRole('button', { name: 'Link thread', exact: true }).click();
}

export const threadId = (page: Page) => new URL(page.url()).searchParams.get('threadId');
export async function shot(page: Page, name: string) {
  if (process.env.THREAD_LINKS_SHOTS === '1') {
    await page.screenshot({ path: test.info().outputPath(`${name}.png`) });
  }
}

export async function expectNoHorizontalScroll(page: Page) {
  await expect
    .poll(() =>
      panel(page).evaluate((dialog) => {
        const scrollAreas = [dialog, ...dialog.querySelectorAll('*')].filter((el) =>
          ['auto', 'scroll'].includes(getComputedStyle(el).overflowY)
        );
        return (
          scrollAreas.length > 0 &&
          scrollAreas.every((el) => el.scrollWidth <= el.clientWidth && el.scrollLeft === 0)
        );
      })
    )
    .toBe(true);
}

export const permalink = (room: string, event: string) => `https://matrix.to/#/${room}/${event}`;

export async function seedRooms(encryptMap = false) {
  const user = await registerDisposableUser(
    `thread_links_${Date.now().toString(36)}_${test.info().project.name}`,
    PASSWORD
  );
  const trail = await createRoom(HS, user.accessToken, { name: 'Trail launch' });
  const map = await createRoom(HS, user.accessToken, { name: 'Map workshop' });
  const send = (room: string, body: string, content = {}) =>
    sendRoomMessage(HS, user.accessToken, room, { msgtype: 'm.text', body, ...content });
  const launch = await send(trail, LAUNCH);
  const anchor = await send(trail, ANCHOR, threadRelation(launch));
  const printing = await send(map, MAP);
  const route = await send(map, MAP_REPLY, threadRelation(printing));
  // An existing room can turn on encryption; the roots and these earlier replies stay readable.
  if (encryptMap) {
    await sendStateEvent(HS, user.accessToken, map, 'm.room.encryption', '', {
      algorithm: 'm.megolm.v1.aes-sha2',
    });
  }
  return { trail, map, launch, anchor, printing, route, user, send };
}

export const login = (page: Page, user: DisposableUser) =>
  loginWithPassword(page, { homeserver: HS, username: user.username, password: user.password });

export async function seed(page: Page, encryptMap = false) {
  const data = await seedRooms(encryptMap);
  await login(page, data.user);
  await page.goto(threadPath(data.trail, data.launch));
  await expect(row(page, data.anchor)).toBeVisible({ timeout: TIMEOUT });
  return data;
}

export async function checkJump(page: Page, root: string, id: string) {
  await expect.poll(() => threadId(page), { timeout: TIMEOUT }).toBe(root);
  await expect(row(page, id)).toHaveAttribute('data-highlighted', 'true', { timeout: TIMEOUT });
}

export const setupThreadLinkTest = () => {
  test.beforeEach(async () => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HS}; run just hs-up`);
    test.setTimeout(180_000);
  });
};
