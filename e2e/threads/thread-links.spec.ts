import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { DISPOSABLE_HOMESERVER as HS } from '../helpers/disposableAccounts';
import { matrixFetch, sendStateEvent, threadRelation } from '../helpers/matrix';
import {
  TIMEOUT,
  links,
  login,
  openLinkPicker,
  panel,
  pasteThreadLink,
  permalink,
  row,
  seed,
  seedRooms,
  setupThreadLinkTest,
  threadId,
  threadPath,
} from './threadLinkTestHelpers';

setupThreadLinkTest();

test('the picker links a reply; pasted URLs and externally seeded forks do not link @webkit', async ({
  page,
}) => {
  const { trail, launch, anchor, map, printing, route, send } = await seed(page);
  const href = permalink(map, route);
  const message = await send(trail, `See ${href}`, threadRelation(launch));
  const fork = await send(trail, 'Check the detour on foot', {
    'io.mindroom.fork': { thread_id: launch, event_id: anchor },
  });
  await expect(row(page, message)).toBeVisible({ timeout: TIMEOUT });
  await page.goto(threadPath(trail, fork));
  await expect(row(page, fork)).toBeVisible({ timeout: TIMEOUT });
  await expect(links(page)).toHaveCount(0);
  await page.goto(threadPath(trail, launch));
  await expect(row(page, message)).toBeVisible({ timeout: TIMEOUT });
  await expect(links(page)).toHaveCount(0);

  const picker = await openLinkPicker(page);
  await pasteThreadLink(picker, permalink(trail, anchor));
  await expect(picker.getByText('Choose a different thread in a room you can use.')).toBeVisible();
  await pasteThreadLink(picker, href);
  await expect(picker).toHaveCount(0, { timeout: TIMEOUT });
  await links(page).click();
  await panel(page)
    .getByRole('button', { name: /Untitled thread/ })
    .click();
  await expect.poll(() => threadId(page), { timeout: TIMEOUT }).toBe(printing);
  expect(decodeURIComponent(new URL(page.url()).pathname)).not.toContain(route);
  await expect(row(page, route)).toBeVisible({ timeout: TIMEOUT });
  await links(page).click();
  await panel(page).getByRole('button', { name: 'Unlink thread' }).click();
  await expect(links(page)).toHaveCount(0, { timeout: TIMEOUT });
  await page.goto(threadPath(trail, launch));
  await expect(row(page, anchor)).toBeVisible({ timeout: TIMEOUT });
  await expect(links(page)).toHaveCount(0);
});

test('reopens a cross-room pair outside the initial sync window @webkit', async ({ page }) => {
  const { trail, launch, anchor, map, printing, route, user } = await seedRooms();
  const id = randomBytes(32).toString('hex');
  const pair = [
    [trail, launch],
    [map, printing],
  ] as const;
  await Promise.all(
    pair.map(async ([room, root], i) => {
      const [peerRoomId, peerThreadId] = i === 0 ? pair[1] : pair[0];
      await matrixFetch(
        HS,
        `/rooms/${encodeURIComponent(room)}/send/io.mindroom.thread.link/${id}`,
        {
          method: 'PUT',
          accessToken: user.accessToken,
          body: JSON.stringify({
            v: 2,
            op: 'link',
            id,
            peer_room_id: peerRoomId,
            peer_thread_id: peerThreadId,
            'io.mindroom.suppress_push': true,
            'm.relates_to': { rel_type: 'm.reference', event_id: root },
          }),
        }
      );
      await Promise.all(
        Array.from({ length: 48 }, (_, i) =>
          sendStateEvent(HS, user.accessToken, room, 'm.room.topic', '', {
            topic: `Site notes ${i}`,
          })
        )
      );
    })
  );
  await login(page, user);
  await page.goto(threadPath(trail, launch));
  await expect(row(page, anchor)).toBeVisible({ timeout: TIMEOUT });
  await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
  await links(page).click();
  await panel(page)
    .getByRole('button', { name: /Untitled thread/ })
    .click();
  await expect(row(page, route)).toBeVisible({ timeout: TIMEOUT });
  await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
});
