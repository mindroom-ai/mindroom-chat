import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { DISPOSABLE_HOMESERVER as HS, registerDisposableUser } from '../helpers/disposableAccounts';
import {
  joinRoom,
  matrixFetch,
  sendStateEvent,
  setAccountData,
  threadRelation,
} from '../helpers/matrix';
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

const markerType = 'io.mindroom.thread.link';

const sendMarker = (
  accessToken: string,
  room: string,
  root: string,
  content: Record<string, unknown>
) =>
  matrixFetch<{ event_id: string }>(
    HS,
    `/rooms/${encodeURIComponent(room)}/send/${markerType}/${randomBytes(16).toString('hex')}`,
    {
      method: 'PUT',
      accessToken,
      body: JSON.stringify({
        ...content,
        v: 2,
        'io.mindroom.suppress_push': true,
        'm.relates_to': { rel_type: 'm.reference', event_id: root },
      }),
    }
  );

async function seedPair({
  trail,
  launch,
  map,
  printing,
  user,
}: Awaited<ReturnType<typeof seedRooms>>) {
  const id = randomBytes(32).toString('hex');
  const link = (room: string, root: string, peerRoom: string, peerRoot: string) =>
    sendMarker(user.accessToken, room, root, {
      op: 'link',
      id,
      peer_room_id: peerRoom,
      peer_thread_id: peerRoot,
    });
  const halves = await Promise.all([
    link(trail, launch, map, printing),
    link(map, printing, trail, launch),
  ]);
  return { id, halves };
}

const ageMarkers = (accessToken: string, ...rooms: string[]) =>
  Promise.all(
    rooms.flatMap((room) =>
      Array.from({ length: 48 }, (_, i) =>
        sendStateEvent(HS, accessToken, room, 'm.room.topic', '', { topic: `Site notes ${i}` })
      )
    )
  );

test('reopens a cross-room pair outside the initial sync window @webkit', async ({ page }) => {
  const data = await seedRooms();
  const { trail, launch, anchor, map, route, user } = data;
  await seedPair(data);
  await ageMarkers(user.accessToken, trail, map);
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

test('cold open respects a peer unlink by an ignored user @webkit', async ({ page }) => {
  const data = await seedRooms();
  const { trail, launch, anchor, map, printing, user } = data;
  const unlinker = await registerDisposableUser(
    `unlinker_${randomBytes(16).toString('hex')}`,
    user.password
  );
  await matrixFetch(HS, `/rooms/${encodeURIComponent(map)}/invite`, {
    method: 'POST',
    accessToken: user.accessToken,
    body: JSON.stringify({ user_id: unlinker.userId }),
  });
  await joinRoom(HS, unlinker.accessToken, map);
  const {
    id,
    halves: [localLink, peerLink],
  } = await seedPair(data);
  const unlink = await sendMarker(unlinker.accessToken, map, printing, { id, op: 'unlink' });
  await ageMarkers(user.accessToken, trail, map);
  await setAccountData(HS, user.accessToken, user.userId, 'm.ignored_user_list', {
    ignored_users: { [unlinker.userId]: {} },
  });

  const initialSync = page.waitForResponse(
    (response) => {
      const url = new URL(response.url());
      return response.ok() && url.pathname.endsWith('/sync') && !url.searchParams.has('since');
    },
    { timeout: TIMEOUT }
  );
  const peerHistory = page.waitForResponse(
    (response) =>
      response.ok() &&
      decodeURIComponent(new URL(response.url()).pathname).endsWith(
        `/rooms/${map}/relations/${printing}/m.reference/${markerType}`
      ),
    { timeout: TIMEOUT }
  );
  await login(page, user);
  await page.goto(threadPath(trail, launch));
  await expect(row(page, anchor)).toBeVisible({ timeout: TIMEOUT });
  type EventId = { event_id: string };
  const sync = (await (await initialSync).json()) as {
    rooms: { join: Record<string, { timeline: { events: EventId[] } }> };
  };
  const initialIds = (room: string) =>
    sync.rooms.join[room]?.timeline.events.map((e) => e.event_id);
  expect(initialIds(trail)).toBeDefined();
  expect(initialIds(trail)).not.toContain(localLink.event_id);
  expect(initialIds(map)).toBeDefined();
  expect(initialIds(map)).not.toContain(peerLink.event_id);
  expect(initialIds(map)).not.toContain(unlink.event_id);
  const history = (await (await peerHistory).json()) as { chunk: EventId[] };
  const peerIds = history.chunk.map((event) => event.event_id);
  expect(peerIds).toContain(peerLink.event_id);
  // Neither sync nor the reciprocal half tells the client the pair was removed.
  expect(peerIds, 'peer relations must retain cancellations from ignored users').toContain(
    unlink.event_id
  );
  await expect(links(page)).toHaveCount(0);
});
