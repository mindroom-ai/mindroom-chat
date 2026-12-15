import { expect, test } from '@playwright/test';
import { deferred } from '../helpers/threadHistory';
import { createClient } from 'matrix-js-sdk';
import { DISPOSABLE_HOMESERVER as HS, type DisposableUser } from '../helpers/disposableAccounts';
import { matrixFetch, redactEvent, sendMessageEdit, threadRelation } from '../helpers/matrix';
import {
  MAP,
  TIMEOUT,
  checkJump,
  expectNoHorizontalScroll,
  links,
  login,
  panel,
  permalink,
  row,
  seed,
  seedRooms,
  setupThreadLinkTest,
  shot,
  threadId,
  threadPath,
  openLinkPicker,
  pasteThreadLink,
} from './threadLinkTestHelpers';

const MARKER = 'io.mindroom.thread.link';
const BOOKKEEPING = { 'io.mindroom.suppress_push': true };
const localMarker = (eventId: string) => ({
  'm.relates_to': { rel_type: 'm.reference', event_id: eventId },
});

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

setupThreadLinkTest();

test(
  'links across an encrypted room, jumps both ways, and keeps a backlink after unlinking',
  { tag: '@webkit' },
  async ({ page }) => {
    const { trail, map, launch, printing, route, user, send } = await seed(page, true);
    await expect(links(page)).toHaveCount(0);
    const picker = await openLinkPicker(page);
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
    await openLinkPicker(page);
    await pasteThreadLink(picker, permalink(map, route));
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
  'highlights an edited send’s exact source beyond the live thread context',
  { tag: '@webkit' },
  async ({ page }) => {
    const { user, trail, launch, anchor, send } = await seedRooms();
    // Keep the source beyond both startup history and a single forward relations page.
    for (let batch = 0; batch < 14; batch += 1) {
      await Promise.all(
        Array.from({ length: 32 }, (_, i) =>
          send(trail, `Bridge archive update ${batch * 32 + i}`, threadRelation(launch))
        )
      );
    }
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
    const context = page.waitForResponse(
      (res) =>
        decodeURIComponent(res.url()).includes(`/rooms/${trail}/context/${anchor}`) && res.ok()
    );
    await page.locator('[data-thread-origin="sentFrom"]').click();
    await context;
    await checkJump(page, launch, anchor);
  }
);

// Chromium reliably holds the Matrix requests during this test's cold-open window.
test('highlights an older pasted root after its delayed context loads', async ({ page }) => {
  const { trail, launch, anchor, map, send, user } = await seedRooms();
  const title = 'Archived trail survey';
  const coldRoot = await send(map, title);
  // Keep this standalone out of startup sync. Unlike the pasted root lookup, the thread
  // opener must load context before it can render the row.
  await Promise.all(Array.from({ length: 60 }, (_, i) => send(map, `Later survey note ${i}`)));
  await login(page, user);
  await page.goto(threadPath(trail, launch));
  await expect(row(page, anchor)).toBeVisible({ timeout: TIMEOUT });
  const picker = await openLinkPicker(page);
  await pasteThreadLink(picker, permalink(map, coldRoot));
  await expect(picker).toHaveCount(0, { timeout: TIMEOUT });
  await links(page).click();

  const isContext = (url: URL) =>
    decodeURIComponent(url.pathname).endsWith(`/rooms/${map}/context/${coldRoot}`);
  const { promise: held, resolve: release } = deferred<void>();
  // The thread bootstrap can also fetch the root by ID while context is blocked.
  await page.route(
    (url) =>
      isContext(url) ||
      decodeURIComponent(url.pathname).endsWith(`/rooms/${map}/event/${coldRoot}`),
    async (route) => {
      await held;
      await route.continue();
    }
  );
  try {
    const context = page.waitForRequest((req) => isContext(new URL(req.url())), {
      timeout: TIMEOUT,
    });
    await panel(page).getByRole('button', { name: title, exact: true }).click();
    await context;
    await expect(row(page, coldRoot)).toHaveCount(0);
    await page.evaluate(
      () =>
        new Promise<void>((done) => {
          let frames = 8;
          const next = () => {
            frames -= 1;
            if (frames) requestAnimationFrame(next);
            else done();
          };
          requestAnimationFrame(next);
        })
    );
  } finally {
    release();
  }
  await checkJump(page, coldRoot, coldRoot);
});

test('highlights an older pasted root when context and event reads fail offline', async ({
  page,
}) => {
  const { trail, launch, anchor, map, send, user } = await seedRooms();
  const title = 'Offline archived trail survey';
  const coldRoot = await send(map, title);
  await Promise.all(Array.from({ length: 60 }, (_, i) => send(map, `Later survey note ${i}`)));
  await login(page, user);
  await page.goto(threadPath(trail, launch));
  await expect(row(page, anchor)).toBeVisible({ timeout: TIMEOUT });
  const picker = await openLinkPicker(page);
  await pasteThreadLink(picker, permalink(map, coldRoot));
  await expect(picker).toHaveCount(0, { timeout: TIMEOUT });
  await links(page).click();

  const isContext = (url: URL) =>
    decodeURIComponent(url.pathname).endsWith(`/rooms/${map}/context/${coldRoot}`);
  await page.route(
    (url) =>
      isContext(url) ||
      decodeURIComponent(url.pathname).endsWith(`/rooms/${map}/event/${coldRoot}`),
    (route) => route.abort('internetdisconnected')
  );
  const failedContext = page.waitForEvent('requestfailed', (req) => isContext(new URL(req.url())));
  await panel(page).getByRole('button', { name: title, exact: true }).click();
  await failedContext;
  await checkJump(page, coldRoot, coldRoot);
});
