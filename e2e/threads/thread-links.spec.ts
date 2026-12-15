import { expect, test, type Page } from '@playwright/test';
import { createClient } from 'matrix-js-sdk';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HS,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import {
  matrixFetch,
  redactEvent,
  sendMessageEdit,
  sendRoomMessage,
  sendStateEvent,
  threadRelation,
} from '../helpers/matrix';
import { openMessageMenu } from '../helpers/messageMenu';
import { touch } from '../helpers/touch';

const PASSWORD = 'thread-links-spec-password';
const TIMEOUT = 50_000;
const LAUNCH = 'Plan the coastal trail launch';
const ANCHOR = 'Check the bridge detour before launch.';
const MAP = 'Review the printed trail map';
const MAP_REPLY = 'Mark the route past the old mill.';
const BRANCH = 'Check the bridge detour on foot';
const MARKER = 'io.mindroom.thread.link';
const BOOKKEEPING = { 'io.mindroom.suppress_push': true };
const localMarker = (eventId: string) => ({
  'm.relates_to': { rel_type: 'm.reference', event_id: eventId },
});

const links = (page: Page) => page.locator('[data-linked-threads]');
const panel = (page: Page) => page.getByRole('dialog', { name: 'Linked threads', exact: true });
const row = (page: Page, id: string) =>
  page.getByTestId('thread-column').locator(`[data-message-id="${id}"]`);
const threadId = (page: Page) => new URL(page.url()).searchParams.get('threadId');
async function shot(page: Page, name: string) {
  if (process.env.THREAD_LINKS_SHOTS === '1') {
    await page.screenshot({ path: test.info().outputPath(`${name}.png`) });
  }
}

async function expectNoHorizontalScroll(page: Page) {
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

const permalink = (room: string, event: string) => `https://matrix.to/#/${room}/${event}`;

async function seedRooms(encryptMap = false) {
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

const login = (page: Page, user: DisposableUser) =>
  loginWithPassword(page, { homeserver: HS, username: user.username, password: PASSWORD });

async function seed(page: Page, encryptMap = false) {
  const data = await seedRooms(encryptMap);
  await login(page, data.user);
  await page.goto(
    `/home/${encodeURIComponent(data.trail)}/?threadId=${encodeURIComponent(data.launch)}`
  );
  await expect(row(page, data.anchor)).toBeVisible({ timeout: TIMEOUT });
  return data;
}

const sendPlainMarker = (user: DisposableUser, room: string, content: Record<string, unknown>) =>
  matrixFetch<{ event_id: string }>(
    HS,
    `/rooms/${encodeURIComponent(room)}/send/${MARKER}/${crypto.randomUUID()}`,
    {
      accessToken: user.accessToken,
      method: 'PUT',
      body: JSON.stringify(content),
    }
  );

async function checkJump(page: Page, root: string, id: string) {
  await expect.poll(() => threadId(page), { timeout: TIMEOUT }).toBe(root);
  await expect(row(page, id)).toHaveAttribute('data-highlighted', 'true', { timeout: TIMEOUT });
}

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HS}; run just hs-up`);
  test.setTimeout(180_000);
});

test(
  'links across an encrypted room, jumps both ways, and keeps a backlink after unlinking',
  { tag: '@webkit' },
  async ({ page }) => {
    const { trail, map, launch, printing, route, user, send } = await seed(page, true);
    await expect(links(page)).toHaveCount(0);
    await page
      .getByTestId('thread-column')
      .getByRole('button', { name: 'Thread options', exact: true })
      .click();
    await page.getByRole('menuitem', { name: 'Link a thread…' }).click();
    const picker = page.getByRole('dialog', { name: 'Link a thread…' });
    await picker.getByRole('searchbox').fill('printed trail');
    await picker
      .getByRole('menuitemradio', { name: /Review the printed trail map/ })
      .click({ timeout: TIMEOUT });
    await picker.getByRole('button', { name: 'Link thread', exact: true }).click();
    await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
    const wire = await matrixFetch<{ chunk: { type: string; content: Record<string, unknown> }[] }>(
      HS,
      `/rooms/${encodeURIComponent(map)}/relations/${encodeURIComponent(printing)}/m.reference`,
      { apiVersion: 'v1', accessToken: user.accessToken }
    );
    expect(wire.chunk).toHaveLength(1);
    expect(wire.chunk[0]).toMatchObject({
      type: 'm.room.encrypted',
      content: { 'm.relates_to': { rel_type: 'm.reference', event_id: printing } },
    });
    expect(wire.chunk[0]?.content).not.toHaveProperty('id');
    expect(wire.chunk[0]?.content).not.toHaveProperty('op');
    await page.reload();
    await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
    await links(page).click();
    await expect(panel(page).getByText('Map workshop')).toBeVisible();
    await shot(page, 'desktop-linked-threads');
    await panel(page).getByRole('button', { name: MAP }).click();
    await checkJump(page, printing, printing);
    await page.goBack();
    await expect.poll(() => threadId(page)).toBe(launch);
    await page.goForward();
    await checkJump(page, printing, printing);
    await page.goBack();
    await expect.poll(() => threadId(page)).toBe(launch);

    const mention = await send(
      trail,
      `Consult the route and double-check the old mill, visitor centre and northern footbridge before the volunteers arrive: ${permalink(map, route)}`,
      threadRelation(launch)
    );
    await links(page).click();
    await expectNoHorizontalScroll(page);
    await panel(page)
      .getByRole('button', { name: /^Reference\b/ })
      .click({ timeout: TIMEOUT });
    await checkJump(page, printing, route);
    await links(page).click();
    await panel(page).getByRole('button', { name: 'Unlink manual connection' }).click();
    await expect(panel(page).getByRole('button', { name: 'Manually linked' })).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await panel(page)
      .getByRole('button', { name: /Referenced by.*Consult the route/ })
      .click();
    await checkJump(page, launch, mention);
    await links(page).click();
    await expect(panel(page).getByRole('button', { name: /^Reference\b/ })).toBeVisible();
    await sendMessageEdit(
      HS,
      user.accessToken,
      trail,
      mention,
      'Consult the map at the visitor centre.'
    );
    await expect(links(page)).toHaveCount(0);
    await sendMessageEdit(
      HS,
      user.accessToken,
      trail,
      mention,
      `The revised note again points to ${permalink(map, route)}`
    );
    await expect(links(page)).toHaveAccessibleName('Linked threads (1)');
    await redactEvent(HS, user.accessToken, trail, mention);
    await expect(links(page)).toHaveCount(0);

    // Pasting a reply link selects its real thread, not a new thread at that reply.
    await page
      .getByTestId('thread-column')
      .getByRole('button', { name: 'Thread options', exact: true })
      .click();
    await page.getByRole('menuitem', { name: 'Link a thread…' }).click();
    await picker.getByLabel('Or paste a thread link').fill(permalink(map, route));
    await picker.getByRole('button', { name: 'Link thread', exact: true }).click();
    await expect(links(page)).toHaveAccessibleName('Linked threads (1)');
    await links(page).click();
    await panel(page).getByRole('button', { name: MAP }).click();
    await checkJump(page, printing, printing);
  }
);

test(
  'finds old backend-style link halves on visiting both endpoints after reload',
  { tag: '@webkit' },
  async ({ page }) => {
    const { user, trail, map, launch, printing, send } = await seedRooms();
    const marker = { v: 1, op: 'link', id: 'a'.repeat(64), ...BOOKKEEPING };
    await Promise.all([
      sendPlainMarker(user, trail, { ...marker, ...localMarker(launch) }),
      sendPlainMarker(user, map, { ...marker, ...localMarker(printing) }),
    ]);
    // Put both markers beyond normal initial sync, and make the source room most recent.
    const mapArchive = await send(map, 'Map archive');
    const trailArchive = await send(trail, 'Trail archive');
    await Promise.all(
      Array.from({ length: 48 }, (_, i) =>
        send(map, `Map archive update ${i}`, threadRelation(mapArchive))
      )
    );
    await Promise.all(
      Array.from({ length: 48 }, (_, i) =>
        send(trail, `Trail archive update ${i}`, threadRelation(trailArchive))
      )
    );
    await login(page, user);
    await page.goto('/threads/');
    await page.reload();
    const card = (id: string) =>
      page.locator(`[data-space-threads-list] button[data-thread-root-id="${id}"]`);
    const relationPage = (id: string) =>
      page.waitForResponse(
        (res) =>
          decodeURIComponent(res.url()).includes(`/relations/${id}/m.reference/${MARKER}`) &&
          res.ok()
      );
    const first = relationPage(launch);
    await card(launch).click({ timeout: TIMEOUT });
    await first;
    await page.goBack();
    const second = relationPage(printing);
    await card(printing).click({ timeout: TIMEOUT });
    await second;
    await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
    await links(page).click();
    await expect(
      panel(page).getByRole('button', { name: 'Manually linked', exact: true })
    ).toBeVisible();
    await sendPlainMarker(user, trail, { ...marker, op: 'unlink', ...localMarker(launch) });
    await expect(links(page)).toHaveCount(0);
  }
);

for (const encrypted of [false, true]) {
  test(
    `reads a backend-style origin marker in a ${encrypted ? 'Megolm' : 'plain'} room`,
    { tag: '@webkit' },
    async ({ page }) => {
      const { user, trail, map, launch, printing, route, send } = await seed(page, encrypted);
      const id = 'f'.repeat(64);
      const marker = {
        v: 1,
        op: 'origin',
        id,
        event_id: route,
        ...localMarker(printing),
        ...BOOKKEEPING,
        'com.mindroom.turn_restrictions': { no_tools: true },
      };
      const received = await send(trail, 'The printed map is ready for the launch.', {
        ...threadRelation(launch),
        'io.mindroom.origin': { v: 1, id },
      });
      if (encrypted) {
        const { device_id: deviceId } = await matrixFetch<{ device_id: string }>(
          HS,
          '/account/whoami',
          {
            accessToken: user.accessToken,
          }
        );
        const sender = createClient({
          baseUrl: HS,
          userId: user.userId,
          accessToken: user.accessToken,
          deviceId,
        });
        await sender.initRustCrypto({ useIndexedDB: false });
        try {
          await sender.startClient();
          await expect.poll(() => sender.isInitialSyncComplete()).toBe(true);
          const { event_id: markerId } = await sender.sendEvent(
            map,
            MARKER as never,
            marker as never
          );
          const encryptedEvent = await matrixFetch<{
            type: string;
            content: Record<string, unknown>;
          }>(HS, `/rooms/${encodeURIComponent(map)}/event/${encodeURIComponent(markerId)}`, {
            accessToken: user.accessToken,
          });
          expect(encryptedEvent.type).toBe('m.room.encrypted');
          expect(encryptedEvent.content).not.toHaveProperty('op');
        } finally {
          sender.stopClient();
        }
      } else {
        await sendPlainMarker(user, map, marker);
      }
      await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
      await page.locator('[data-thread-origin="sentFrom"]').click();
      await checkJump(page, printing, route);
      await page.locator('[data-thread-origin="sent"]').click();
      await checkJump(page, launch, received);
    }
  );
}

test(
  'recovers an edited send’s exact older source on a cold destination open',
  { tag: '@webkit' },
  async ({ page }) => {
    const { user, trail, launch, anchor, send } = await seedRooms();
    // The trigger is no longer the recent or bundled reply in the source thread.
    await Promise.all(
      Array.from({ length: 48 }, (_, i) =>
        send(trail, `Bridge archive update ${i}`, threadRelation(launch))
      )
    );
    const destination = await send(trail, 'Archive the bridge measurements');
    const received = await send(trail, 'Initial measurement: 17 metres', {
      ...threadRelation(destination),
      'io.mindroom.origin': { v: 1, thread_id: launch, event_id: anchor },
    });
    const corrected = 'Corrected measurement: 19 metres';
    await sendMessageEdit(HS, user.accessToken, trail, received, corrected);
    await login(page, user);
    const exactSource = page.waitForResponse(
      (res) => decodeURIComponent(res.url()).includes(`/rooms/${trail}/event/${anchor}`) && res.ok()
    );
    await page.goto(
      `/home/${encodeURIComponent(trail)}/${encodeURIComponent(received)}?threadId=${encodeURIComponent(destination)}`
    );
    await expect(row(page, received)).toContainText(corrected, { timeout: TIMEOUT });
    await exactSource;
    await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
    await page.locator('[data-thread-origin="sentFrom"]').click();
    await checkJump(page, launch, anchor);
  }
);

test.describe('phone thread links', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test(
    'shows distinct reference spots without repeating a jump',
    { tag: '@webkit' },
    async ({ page }) => {
      const { trail, map, launch, printing, route, send } = await seed(page);
      const messages = [
        ['Morning check', route],
        ['Bring a ruler', printing],
        ['Confirm the marked detour', route],
        ['Return to the old mill', route],
      ] as const;
      const mentions = await Promise.all(
        messages.map(([text, target]) =>
          send(trail, `${text}: ${permalink(map, target)}`, threadRelation(launch))
        )
      );
      await links(page).tap();
      const outgoing = panel(page).getByRole('button', { name: /^Reference\b/ });
      await expect(outgoing).toHaveCount(2);
      await outgoing.filter({ hasText: MAP_REPLY }).tap();
      await checkJump(page, printing, route);

      await links(page).tap();
      const incoming = panel(page).getByRole('button', { name: /^Referenced by\b/ });
      await expect(incoming).toHaveCount(4);
      for (const [text] of messages) {
        await expect(incoming.filter({ hasText: text })).toBeVisible();
        await expect(
          panel(page).getByRole('button', { name: new RegExp(`Referenced by.*${text}`) })
        ).toHaveCount(1);
      }
      await expectNoHorizontalScroll(page);
      await incoming.last().scrollIntoViewIfNeeded();
      await expectNoHorizontalScroll(page);
      await shot(page, 'phone-reference-spots');
      await incoming.filter({ hasText: messages[2][0] }).tap();
      await checkJump(page, launch, mentions[2]!);
    }
  );

  test(
    'starts a fresh root, opens the phone sheet and follows start and send anchors',
    { tag: '@webkit' },
    async ({ page }) => {
      const { trail, launch, anchor, user, send } = await seed(page);
      await openMessageMenu(page, row(page, anchor), 'bridge', true);
      await page.getByRole('menuitem', { name: 'Start linked thread' }).click();
      const dialog = page.getByRole('dialog', { name: 'Start linked thread' });
      await dialog.getByLabel('First message').fill(BRANCH);
      await dialog.getByRole('button', { name: 'Create thread' }).click();
      await expect.poll(() => threadId(page), { timeout: TIMEOUT }).not.toBe(launch);
      const branch = threadId(page)!;
      await expect(row(page, branch)).toContainText(BRANCH, { timeout: TIMEOUT });
      await expect(row(page, anchor)).toHaveCount(0);
      const root = await matrixFetch<{ content: Record<string, unknown> }>(
        HS,
        `/rooms/${encodeURIComponent(trail)}/event/${encodeURIComponent(branch)}`,
        { accessToken: user.accessToken }
      );
      expect(root.content['io.mindroom.origin']).toEqual({
        v: 1,
        thread_id: launch,
        event_id: anchor,
      });
      expect(root.content).not.toHaveProperty('m.relates_to');
      expect(root.content).not.toHaveProperty('io.mindroom.fork');

      await links(page).click();
      await expect(
        panel(page).getByRole('button', { name: 'Started from', exact: true })
      ).toBeVisible();
      await shot(page, 'phone-linked-threads');
      await panel(page).getByRole('button', { name: 'Started from', exact: true }).click();
      await checkJump(page, launch, anchor);
      await shot(page, 'phone-started-marker');
      await page.locator('[data-thread-origin="started"]').click();
      await checkJump(page, branch, branch);
      const column = page.getByTestId('thread-column');
      const back = column.getByRole('button', { name: 'Back', exact: true });
      const expectRoomFocus = () =>
        expect(page).toHaveURL(
          (url) =>
            decodeURIComponent(url.pathname).replace(/\/$/, '').endsWith(`/${trail}/${branch}`) &&
            url.searchParams.get('focusEvent') === '1' &&
            !url.searchParams.has('threadId')
        );
      await back.tap();
      await expectRoomFocus();

      await page.goto(`/home/${encodeURIComponent(trail)}/?threadId=${encodeURIComponent(launch)}`);
      await column.locator('[data-thread-origin="started"]').tap();
      await checkJump(page, branch, branch);
      const swipeBack = () =>
        touch(
          column,
          [
            { type: 'start' },
            { type: 'move', dx: 30, dy: 0 },
            { type: 'move', dx: 150, dy: 0 },
            { type: 'move', dx: 280, dy: 0 },
            { type: 'end' },
          ],
          'start'
        );
      await swipeBack();
      await expectRoomFocus();

      await page.goto('/threads/');
      const card = page.locator(
        `[data-space-threads-list] button[data-thread-root-id="${launch}"]`
      );
      await card.tap({ timeout: TIMEOUT });
      await column.locator('[data-thread-origin="started"]').tap();
      await checkJump(page, branch, branch);
      await back.tap();
      await expect(page).toHaveURL(/\/threads\/$/);
      await expect(card).toBeVisible();
      await card.tap();
      await column.locator('[data-thread-origin="started"]').tap();
      await checkJump(page, branch, branch);
      await swipeBack();
      await expect(page).toHaveURL(/\/threads\/$/);
      await expect(card).toBeVisible();
      await card.tap();
      await expect(row(page, anchor)).toBeVisible();

      const result = await send(trail, 'The footbridge is open.', threadRelation(branch));
      const received = await send(trail, 'The detour is clear for launch.', {
        ...threadRelation(launch),
        'io.mindroom.origin': { v: 1, thread_id: branch, event_id: result },
      });
      await page.locator('[data-thread-origin="sentFrom"]').click({ timeout: TIMEOUT });
      await checkJump(page, branch, result);
      await page.locator('[data-thread-origin="sent"]').click();
      await checkJump(page, launch, received);
    }
  );
});
