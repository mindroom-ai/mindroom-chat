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

export const TIMEOUT = 50_000;
export const links = (page: Page) => page.locator('[data-linked-threads]');
export const panel = (page: Page) =>
  page.getByRole('dialog', { name: 'Linked threads', exact: true });
export const row = (page: Page, id: string) =>
  page.getByTestId('thread-column').locator(`[data-message-id="${id}"]`);
export const threadPath = (roomId: string, rootId: string) =>
  `/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`;
export const permalink = (room: string, event: string) => `https://matrix.to/#/${room}/${event}`;
export const threadId = (page: Page) => new URL(page.url()).searchParams.get('threadId');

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

export async function seedRooms(encryptMap = false) {
  const user = await registerDisposableUser(
    `thread_links_${Date.now().toString(36)}_${test.info().project.name}`,
    'thread-links-spec-password'
  );
  const trail = await createRoom(HS, user.accessToken, { name: 'Trail launch' });
  const map = await createRoom(HS, user.accessToken, { name: 'Map workshop' });
  const send = (room: string, body: string, content = {}) =>
    sendRoomMessage(HS, user.accessToken, room, { msgtype: 'm.text', body, ...content });
  const launch = await send(trail, 'Plan the coastal trail launch');
  const anchor = await send(
    trail,
    'Check the bridge detour before launch.',
    threadRelation(launch)
  );
  const printing = await send(map, 'Review the printed trail map');
  const route = await send(map, 'Mark the route past the old mill.', threadRelation(printing));
  if (encryptMap)
    await sendStateEvent(HS, user.accessToken, map, 'm.room.encryption', '', {
      algorithm: 'm.megolm.v1.aes-sha2',
    });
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

export const setupThreadLinkTest = () => {
  test.beforeEach(async () => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HS}`);
    test.setTimeout(180_000);
  });
};
