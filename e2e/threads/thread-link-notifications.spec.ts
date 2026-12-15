import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { homeRoomBadgeCount, sendFromComposer } from '../helpers/agentStack';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HS,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  joinRoom,
  matrixFetch,
  sendRoomMessage,
  sendStateEvent,
  threadRelation,
} from '../helpers/matrix';

const SUPPRESS = 'io.mindroom.suppress_push';
const ENCRYPTED = 'm.room.encrypted';
const PLAIN_MARKER = 'io.mindroom.thread.link';
const TIMEOUT = 50_000;

type WireEvent = { event_id: string; type: string; content: Record<string, unknown> };
type JoinedRoom = {
  timeline: { events: WireEvent[] };
  unread_notifications?: { notification_count?: number };
};

const relatesTo = (rootId: string) => ({ rel_type: 'm.reference', event_id: rootId });
const threadPath = (roomId: string, rootId: string) =>
  `/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`;

test('thread link markers leave unread counts alone @webkit', async ({
  page,
  browser,
  baseURL,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HS}`);
  test.setTimeout(180_000);
  const run = randomUUID().replaceAll('-', '');
  const password = 'thread-link-notifications-spec';
  const [writer, reader] = await Promise.all([
    registerDisposableUser(`marker_writer_${run}`, password),
    registerDisposableUser(`marker_reader_${run}`, password),
  ]);

  const seed = async (name: string, encrypted: boolean) => {
    const room = await createRoom(HS, writer.accessToken, { name, invite: [reader.userId] });
    const send = (body: string, relation = {}) =>
      sendRoomMessage(HS, writer.accessToken, room, { msgtype: 'm.text', body, ...relation });
    const root = await send(name);
    const reply = await send('A seeded reply', threadRelation(root));
    await joinRoom(HS, reader.accessToken, room);
    if (encrypted) {
      // The writer never opens this destination before linking and unlinking it.
      await sendRoomMessage(HS, reader.accessToken, room, {
        msgtype: 'm.text',
        body: 'Remember to bring the field notebook.',
      });
      await sendStateEvent(HS, writer.accessToken, room, 'm.room.encryption', '', {
        algorithm: 'm.megolm.v1.aes-sha2',
      });
    }
    // Deliberately use All Messages so the encrypted client recount must honor suppression too.
    await matrixFetch(HS, `/pushrules/global/room/${encodeURIComponent(room)}`, {
      method: 'PUT',
      accessToken: reader.accessToken,
      body: JSON.stringify({ actions: ['notify'] }),
    });
    return { room, root, reply };
  };

  const plain = await seed('Trail planning', false);
  const secure = await seed('Bridge survey', true);
  const roomIds = [plain.room, secure.room];
  const recipient = { accessToken: reader.accessToken };
  const sync = async () => {
    const filter = encodeURIComponent(
      JSON.stringify({ room: { rooms: roomIds, timeline: { limit: 20 } } })
    );
    return (
      await matrixFetch<{ rooms: { join: Record<string, JoinedRoom> } }>(
        HS,
        `/sync?timeout=0&filter=${filter}`,
        recipient
      )
    ).rooms.join;
  };
  const notifications = async () =>
    (
      await matrixFetch<{
        notifications: { event: WireEvent; read: boolean }[];
      }>(HS, '/notifications?limit=50', recipient)
    ).notifications;
  const notificationIds = async () => (await notifications()).map(({ event }) => event.event_id);
  const unread = (rooms: Record<string, JoinedRoom>) =>
    roomIds.map((room) => rooms[room]?.unread_notifications?.notification_count ?? 0);
  const references = (room: JoinedRoom | undefined) =>
    room?.timeline.events.filter((event) => {
      const relation = event.content['m.relates_to'] as { rel_type?: string } | undefined;
      return relation?.rel_type === 'm.reference';
    }) ?? [];

  const readerContext = await browser.newContext({ baseURL });
  try {
    const readerPage = await readerContext.newPage();
    await loginWithPassword(readerPage, { homeserver: HS, username: reader.username, password });
    await readerPage.goto('/home/');
    await expect
      .poll(() => homeRoomBadgeCount(readerPage, secure.room), { timeout: TIMEOUT })
      .toBe(0);
    expect(unread(await sync())).toEqual([0, 0]);
    const baselineNotifications = await notificationIds();

    await loginWithPassword(page, { homeserver: HS, username: writer.username, password });
    await page.goto(threadPath(plain.room, plain.root));
    const column = page.getByTestId('thread-column');
    await expect(column.locator(`[data-message-id="${plain.reply}"]`)).toBeVisible({
      timeout: TIMEOUT,
    });
    const writerUnread = () => homeRoomBadgeCount(page, secure.room);
    await expect.poll(writerUnread, { timeout: TIMEOUT }).toBe(1);
    await column.getByRole('button', { name: 'Thread options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Link a thread…' }).click();
    const picker = page.getByRole('dialog', { name: 'Link a thread…' });
    await picker.getByRole('searchbox').fill('Bridge survey');
    await picker
      .getByRole('menuitemradio', { name: /^Bridge survey Bridge survey$/ })
      .click({ timeout: TIMEOUT });
    await picker.getByRole('button', { name: 'Link thread', exact: true }).click();

    const checkMarkers = async (operation: 'link' | 'unlink', count: number) => {
      await expect
        .poll(
          async () => {
            const rooms = await sync();
            return roomIds.map((room) => references(rooms[room]).length);
          },
          { timeout: TIMEOUT }
        )
        .toEqual([count, count]);
      const rooms = await sync();
      const clear = references(rooms[plain.room]).at(-1);
      const encrypted = references(rooms[secure.room]).at(-1);
      expect(clear).toMatchObject({
        type: PLAIN_MARKER,
        content: { op: operation, [SUPPRESS]: true },
      });
      expect(encrypted).toMatchObject({
        type: ENCRYPTED,
        content: {
          algorithm: 'm.megolm.v1.aes-sha2',
          ciphertext: expect.any(String),
          'm.relates_to': relatesTo(secure.root),
          [SUPPRESS]: true,
        },
      });
      expect(encrypted?.content).not.toHaveProperty('id');
      expect(encrypted?.content).not.toHaveProperty('op');
      expect(encrypted?.content).not.toHaveProperty('v');
      expect(unread(rooms), `${operation} recipient unread deltas`).toEqual([0, 0]);
      await expect.poll(writerUnread, { timeout: TIMEOUT }).toBe(1);
      expect(await notificationIds(), `${operation} unread notifications`).toEqual(
        baselineNotifications
      );
    };
    await checkMarkers('link', 1);

    await page.getByRole('button', { name: 'Linked threads (1)', exact: true }).click();
    await page.getByRole('button', { name: 'Unlink manual connection' }).click();
    await checkMarkers('unlink', 2);

    await page.goto(threadPath(secure.room, secure.root));
    await expect(column.locator(`[data-message-id="${secure.reply}"]`)).toBeVisible({
      timeout: TIMEOUT,
    });
    await sendFromComposer(page, 'The bridge inspection is complete.');
    await expect.poll(async () => unread(await sync()), { timeout: TIMEOUT }).toEqual([0, 1]);
    const encryptedMessage = (await sync())[secure.room]?.timeline.events.at(-1);
    expect(encryptedMessage).toMatchObject({
      type: ENCRYPTED,
      content: {
        'm.relates_to': { rel_type: 'm.thread', event_id: secure.root },
      },
    });
    expect(encryptedMessage?.content).not.toHaveProperty([SUPPRESS]);
    expect(
      (await notifications()).filter(({ event }) => !baselineNotifications.includes(event.event_id))
    ).toMatchObject([{ event: { event_id: encryptedMessage?.event_id }, read: false }]);
    await expect
      .poll(() => homeRoomBadgeCount(readerPage, secure.room), { timeout: TIMEOUT })
      .toBe(1);
  } finally {
    await readerContext.close();
  }
});
