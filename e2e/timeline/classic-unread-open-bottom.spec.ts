import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  joinRoom,
  matrixFetch,
  seedRoomOverviewState,
  sendRoomMessage,
  sendStateEvent,
  setAccountData,
} from '../helpers/matrix';
import { deferred } from '../helpers/threadHistory';
import { blockWebKitServiceWorkers } from '../helpers/webkit';

// Keep WebKit's backward history requests visible to Playwright's route gate.
test.use({ viewport: { width: 1280, height: 800 }, ...blockWebKitServiceWorkers });
test.describe.configure({ timeout: 120_000 });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const fixture = async (kind: string, project: string) => {
  const run = `${kind}_${project}_${Date.now().toString(36)}`;
  const password = 'classic-unread-open-spec-password';
  const reader = await registerDisposableUser(`cuo_reader_${run}`, password);
  const writer = await registerDisposableUser(`cuo_writer_${run}`, password);
  const room = async (name: string) => {
    const id = await createRoom(HOMESERVER, reader.accessToken, { name, invite: [writer.userId] });
    await joinRoom(HOMESERVER, writer.accessToken, id);
    return id;
  };
  const send = (roomId: string, body: string, unread = false) =>
    sendRoomMessage(HOMESERVER, (unread ? writer : reader).accessToken, roomId, {
      msgtype: 'm.text',
      body,
    });
  const history = async (id: string, count: number, unread = false) => {
    let last = '';
    for (let index = 1; index <= count; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      last = await send(id, `Entry ${index}\nSecond line\nThird line`, unread);
    }
    return last;
  };
  const prompt = async (id: string) => {
    const event = await send(id, 'Prompt 1');
    await matrixFetch(
      HOMESERVER,
      `/rooms/${encodeURIComponent(id)}/receipt/m.read/${encodeURIComponent(event)}`,
      {
        method: 'POST',
        accessToken: reader.accessToken,
        body: JSON.stringify({ thread_id: 'main' }),
      }
    );
  };
  const login = async (page: Page, ids: string[]) => {
    await loginWithPassword(page, { homeserver: HOMESERVER, username: reader.username, password });
    for (const roomId of ids) {
      // eslint-disable-next-line no-await-in-loop
      await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'classic' });
    }
  };
  return { room, send, history, prompt, login, reader, writer, password };
};

// Navigate within the app, so the second room can reuse the first room's scroller.
const open = (page: Page, roomId: string) =>
  page.evaluate((id) => {
    window.history.pushState({}, '', `/home/${encodeURIComponent(id)}/`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, roomId);

const roomGeometry = (page: Page, replyId?: string, record = false) =>
  page.getByTestId('room-virtual-inner').evaluateHandle(
    (inner, { replyId, record }) => {
      let scroller = inner.parentElement;
      while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) {
        scroller = scroller.parentElement;
      }
      if (!scroller) throw new Error('Timeline scroller missing');
      const root = scroller;
      const read = () => {
        const rect = root.getBoundingClientRect();
        const padding = getComputedStyle(root);
        const viewTop = rect.top + Number.parseFloat(padding.scrollPaddingTop);
        const viewBottom = rect.bottom - Number.parseFloat(padding.scrollPaddingBottom);
        const divider = [...inner.querySelectorAll('[role="separator"]')]
          .find((node) => node.textContent?.includes('New Messages'))
          ?.getBoundingClientRect();
        const reply = replyId && inner.querySelector(`[data-message-id="${CSS.escape(replyId)}"]`);
        const bounds = reply ? reply.getBoundingClientRect() : undefined;
        const composer = document.querySelector('[data-composer-expanded]');
        const range = root.scrollHeight - root.clientHeight;
        return {
          range,
          gap: range - root.scrollTop,
          dividerInBand: !!divider && divider.top >= viewTop - 1 && divider.bottom <= viewBottom,
          dividerOffset: divider ? divider.top - viewTop : Infinity,
          replyAboveComposer:
            !!bounds && !!composer && bounds.bottom <= composer.getBoundingClientRect().top,
          newestInBand: !!bounds && bounds.top >= viewTop - 1 && bounds.bottom <= viewBottom + 1,
        };
      };
      const samples: ReturnType<typeof read>[] = [];
      let frame = 0;
      const sample = () => {
        samples.push(read());
        frame = requestAnimationFrame(sample);
      };
      if (record) sample();
      return { read, samples, stop: () => cancelAnimationFrame(frame) };
    },
    { replyId, record }
  );

const scrollGeometry = async (page: Page, replyId?: string) => {
  const geometry = await roomGeometry(page, replyId);
  const result = await geometry.evaluate((g) => g.read());
  await geometry.dispose();
  return result;
};

const row = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`);

test(
  'Classic opens a short unread tail at the bottom after a longer room',
  { tag: '@webkit' },
  async ({ page }, testInfo) => {
    const seed = await fixture('short', testInfo.project.name);
    const longer = await seed.room('Room A');
    const previous = await seed.history(longer, 50);
    const shorter = await seed.room('Room B');
    await seed.history(shorter, 18);
    await seed.prompt(shorter);
    const reply = await seed.send(shorter, 'Answer 1\nSecond line\nFinal line', true);
    await seed.login(page, [longer, shorter]);

    await open(page, longer);
    await expect(row(page, previous)).toBeVisible({ timeout: 60_000 });
    await expect.poll(async () => (await scrollGeometry(page)).gap).toBeLessThanOrEqual(2);

    await open(page, shorter);
    await expect(row(page, reply)).toBeVisible({ timeout: 60_000 });
    await expect.poll(async () => (await scrollGeometry(page, reply)).gap).toBeLessThanOrEqual(2);
    expect(await scrollGeometry(page, reply)).toMatchObject({
      dividerInBand: true,
      replyAboveComposer: true,
    });
    await expect(page.getByRole('button', { name: 'Jump to Latest' })).toBeHidden();
  }
);

test(
  'Classic opens long unread history at the marker, not at the bottom',
  { tag: '@webkit' },
  async ({ page }, testInfo) => {
    const seed = await fixture('long', testInfo.project.name);
    const room = await seed.room('Room C');
    await seed.prompt(room);
    // Taller than the viewport, but the read anchor still fits in the startup sync window.
    await seed.history(room, 17, true);
    await seed.login(page, [room]);

    await open(page, room);
    await expect(page.getByRole('separator').filter({ hasText: 'New Messages' })).toBeVisible({
      timeout: 60_000,
    });
    const geometry = await scrollGeometry(page);
    expect(geometry.dividerInBand).toBe(true);
    expect(geometry.dividerOffset).toBeLessThanOrEqual(120);
    expect(geometry.gap).toBeGreaterThan(100);
  }
);

test(
  'Direct Messages keeps a short unread tail in view during older history backfill',
  { tag: '@webkit' },
  async ({ page }, testInfo) => {
    const seed = await fixture('direct', testInfo.project.name);
    const first = await seed.room('Avery');
    const second = await seed.room('Robin');
    const firstReply = await seed.send(first, 'Ready for the demo.', true);
    await seed.history(second, 32);
    // Fill the startup sync window with hidden state, leaving the read anchor and two replies.
    for (let index = 0; index < 18; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sendStateEvent(HOMESERVER, seed.reader.accessToken, second, 'org.example.fixture', '', {
        index,
      });
    }
    await seed.prompt(second);
    await seed.send(second, 'The slides are ready.', true);
    const reply = await seed.send(second, 'See you at the demo.', true);
    await setAccountData(HOMESERVER, seed.reader.accessToken, seed.reader.userId, 'm.direct', {
      [seed.writer.userId]: [first, second],
    });

    const backward = (url: URL) =>
      decodeURIComponent(url.pathname).endsWith(`/rooms/${second}/messages`) &&
      url.searchParams.get('dir') === 'b';
    const release = deferred<void>();
    await page.route(backward, async (route) => {
      await release.promise;
      await route.continue();
    });
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: seed.reader.username,
      password: seed.password,
    });
    await page.getByRole('button', { name: 'Direct Messages', exact: true }).click();
    const nav = page.getByRole('navigation', { name: 'Direct Messages', exact: true });
    const dm = (id: string) => nav.locator(`a[href*="${encodeURIComponent(id)}"]`);
    await dm(first).click();
    await expect(row(page, firstReply)).toBeVisible();
    try {
      await dm(second).click();
      await expect(row(page, reply)).toBeVisible();
      const monitor = await roomGeometry(page, reply, true);
      expect(await monitor.evaluate((m) => m.samples[0])).toMatchObject({
        range: 0,
        dividerInBand: true,
        newestInBand: true,
      });
      const response = page.waitForResponse((res) => backward(new URL(res.url())) && res.ok());
      release.resolve();
      // Only finish measuring once the tall older page has rendered, then let its measurements settle.
      const batch = (await (await response).json()) as { chunk: { type: string }[] };
      // The same page adds the older rows and reaches the room intro.
      expect(batch.chunk.at(-1)?.type).toBe('m.room.create');
      await expect
        .poll(() => monitor.evaluate((m) => m.samples.at(-1)?.range ?? 0))
        .toBeGreaterThan(500);
      const { samples, final } = await monitor.evaluate(async (m) => {
        for (let frame = 0; frame < 20; frame += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise(requestAnimationFrame);
        }
        m.stop();
        return { samples: m.samples, final: m.read() };
      });
      await monitor.dispose();
      expect(samples.filter((s) => !s.newestInBand)).toHaveLength(0);
      expect(Math.max(...samples.map((s) => s.gap))).toBeLessThan(96);
      expect(final).toMatchObject({ dividerInBand: true, replyAboveComposer: true });
      expect(final.gap).toBeLessThanOrEqual(2);
      const latest = page.getByRole('button', { name: 'Jump to Latest' });
      await expect(latest).toBeHidden();

      // A real reader can still scroll away and return with the explicit jump.
      await page.mouse.move(900, 400);
      await page.mouse.wheel(0, -600);
      await expect(latest).toBeVisible();
      await latest.click();
      await expect.poll(async () => (await scrollGeometry(page)).gap).toBeLessThanOrEqual(2);
    } finally {
      release.resolve();
    }
  }
);
